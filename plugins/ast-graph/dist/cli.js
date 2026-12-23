import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { assessWorkspace, canonicalizeWorkspaceRoot, isUnindexableSystemDir, pruneGlobalRegistry, resolveGitHeadSignature, unregisterWorkspaceFromGlobalRegistry, } from './assessor.js';
import { isWorkspaceFilesystemClean } from './candidate-files.js';
import { AstGraphDatabase } from './db.js';
import { activeLockOwner, globalSyncLockPath, syncLockPath, tryAcquireLockFile, } from './sync-lock.js';
import { execFile } from 'node:child_process';
import { attachIntentGuardrailsToBlast, attachIntentGuardrailsToSymbol, buildDriftReport, buildFeaturesReport, buildIntentGraphPayload, captureAntigravitySessions, formatIntentGuardrailsLines, syncFeaturesMarkdown, } from './intent-overlay.js';
import { renderIntentGraphHtml } from './intent-ui.js';
/**
 * Lightweight zero-TypeScript freshness check for read-only CLI queries.
 * When the SQLite index is already populated, schema-current, on the same Git HEAD, and free of
 * modified/added/deleted indexable files, the CLI skips importing `indexer.js` (and `typescript`),
 * cutting cold-start query time from ~650ms down to ~150ms.
 */
function checkFastIndexClean(workspaceRoot, db, outlineHint) {
    db.verifyRepoBinding(workspaceRoot);
    const tracked = db.getTrackedFilesMap();
    const owner = activeLockOwner(syncLockPath(db.dbPath));
    if (owner && owner.pid !== process.pid) {
        if (tracked.size === 0) {
            throw new Error(`INDEX_BUILDING: another process (pid ${owner.pid}) is building the index for ${workspaceRoot}` +
                ` (started ${Math.round((Date.now() - owner.startedAt) / 1000)}s ago); retry shortly.`);
        }
        return { status: 'busy', lockedBy: owner };
    }
    if (tracked.size === 0 || db.schemaRebuilt !== null) {
        return { status: 'needs-indexer' };
    }
    const currentHead = resolveGitHeadSignature(workspaceRoot);
    const storedHead = db.getMeta('last_git_head');
    if (currentHead && currentHead !== storedHead) {
        return { status: 'needs-indexer' };
    }
    // Target-scoped fast path for single-file `outline` (with strict path-segment boundary)
    if (outlineHint) {
        const cleanHint = outlineHint.replace(/\\/g, '/').replace(/^\.\//, '');
        let matchedRel = null;
        if (tracked.has(cleanHint)) {
            matchedRel = cleanHint;
        }
        else {
            const suffix = `/${cleanHint}`;
            for (const rel of tracked.keys()) {
                if (rel.endsWith(suffix)) {
                    matchedRel = rel;
                    break;
                }
            }
        }
        if (!matchedRel)
            return { status: 'needs-indexer' };
        const prev = tracked.get(matchedRel);
        if (!prev)
            return { status: 'needs-indexer' };
        try {
            const stat = fs.statSync(path.join(workspaceRoot, matchedRel));
            if (Math.abs(stat.mtimeMs - prev.mtimeMs) <= 1) {
                return { status: 'clean' };
            }
        }
        catch {
            return { status: 'needs-indexer' };
        }
        return { status: 'needs-indexer' };
    }
    // Repo-wide fast path: pure-Node filesystem scan matching all indexable files (including gitignored)
    return isWorkspaceFilesystemClean(workspaceRoot, tracked)
        ? { status: 'clean' }
        : { status: 'needs-indexer' };
}
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4319;
export function isSqliteBusyError(err) {
    const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '');
    const code = err?.code;
    return (code === 'ERR_SQLITE_ERROR' && /database is locked|SQLITE_BUSY/i.test(msg) ||
        /SQLITE_BUSY|database is locked|database table is locked/i.test(msg));
}
/**
 * Bounded exponential-backoff + random-jitter retry wrapper for transient SQLite lock contention
 * (`SQLITE_BUSY` / `database is locked`) when multiple swarm workers access `ast.db` simultaneously.
 */
export async function withSqliteBusyRetry(operation, options) {
    const maxAttempts = Math.max(1, options?.maxAttempts ?? 5);
    const baseDelayMs = Math.max(5, options?.baseDelayMs ?? 60);
    const maxDelayMs = Math.max(baseDelayMs, options?.maxDelayMs ?? 1200);
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await operation();
        }
        catch (err) {
            lastErr = err;
            if (!isSqliteBusyError(err) || attempt >= maxAttempts) {
                throw err;
            }
            const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
            const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(exp * 0.4)));
            await new Promise((resolve) => setTimeout(resolve, Math.min(maxDelayMs, exp + jitter)));
        }
    }
    throw lastErr;
}
async function fetchDaemonJson(method, endpointPath, body, host = DEFAULT_HOST, port = DEFAULT_PORT, connectTimeoutMs = 50, responseTimeoutMs = 2500) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
            if (settled)
                return;
            settled = true;
            resolve(val);
        };
        const payload = body ? JSON.stringify(body) : undefined;
        const req = http.request({
            hostname: host,
            port,
            path: endpointPath,
            method,
            headers: payload
                ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                }
                : undefined,
        }, (res) => {
            if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
                res.resume();
                finish(null);
                return;
            }
            const chunks = [];
            res.on('data', (chunk) => {
                chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
            });
            res.on('end', () => {
                try {
                    const text = Buffer.concat(chunks).toString('utf8');
                    finish(JSON.parse(text));
                }
                catch {
                    finish(null);
                }
            });
        });
        const connectTimer = setTimeout(() => {
            req.destroy();
            finish(null);
        }, connectTimeoutMs);
        req.on('socket', (socket) => {
            if (!socket.connecting) {
                clearTimeout(connectTimer);
                req.setTimeout(responseTimeoutMs);
                return;
            }
            socket.once('connect', () => {
                clearTimeout(connectTimer);
                req.setTimeout(responseTimeoutMs);
            });
        });
        req.on('timeout', () => {
            clearTimeout(connectTimer);
            req.destroy();
            finish(null);
        });
        req.on('error', () => {
            clearTimeout(connectTimer);
            finish(null);
        });
        if (payload) {
            req.write(payload);
        }
        req.end();
    });
}
function parseFlagValue(args, flag) {
    const idx = args.indexOf(flag);
    if (idx >= 0 && idx + 1 < args.length) {
        return args[idx + 1];
    }
    const eqPrefix = `${flag}=`;
    const eqMatch = args.find((arg) => arg.startsWith(eqPrefix));
    if (eqMatch) {
        return eqMatch.slice(eqPrefix.length);
    }
    return undefined;
}
function oneLine(text, maxLen = 110) {
    if (!text)
        return '';
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 3)}...` : collapsed;
}
/**
 * Marker that separates the actionable summary block from detail lines. Formatters emit it
 * near the end; {@link moveSummaryFirst} hoists it directly under the header line so that
 * truncation only ever drops detail lines, never the summary.
 */
export const SUMMARY_MARKER = '=== TARGET SUMMARY ===';
/**
 * Inline byte budget for MCP/CLI text. Agent harnesses spill tool output above ~5 KB to a
 * file and show the model only the file path (observed in 35% of historical ast_* calls),
 * forcing an extra read round trip. Staying under this budget keeps results inline.
 */
export const INLINE_BYTE_BUDGET = 3800;
export const BATCH_INLINE_BYTE_BUDGET = 4000;
const DETAILS_MARKER = '--- details ---';
function byteLen(text) {
    return Buffer.byteLength(text, 'utf8');
}
/** Hoist the trailing summary block directly beneath the first (header) line. */
export function moveSummaryFirst(text) {
    const idx = text.lastIndexOf(SUMMARY_MARKER);
    if (idx === -1)
        return text;
    const summary = text.slice(idx).trimEnd();
    const head = text.slice(0, idx).trimEnd();
    const nl = head.indexOf('\n');
    const headerLine = nl === -1 ? head : head.slice(0, nl);
    const details = nl === -1 ? '' : head.slice(nl + 1).replace(/\n+$/, '');
    return details.trim()
        ? `${headerLine}\n${summary}\n${DETAILS_MARKER}\n${details}`
        : `${headerLine}\n${summary}`;
}
/**
 * Truncate whole lines from the bottom until the text fits `maxBytes`. Because summaries are
 * hoisted first, only detail lines are dropped. The footer tells the agent how to narrow the
 * query and where the full output lives (tee pattern, as popularized by rtk).
 */
export function enforceInlineSizeCap(text, maxBytes = INLINE_BYTE_BUDGET, options = {}) {
    if (byteLen(text) <= maxBytes)
        return text;
    const lines = text.split('\n');
    const footerFor = (omitted) => `  ... [${omitted} more lines omitted to stay inline <${(maxBytes / 1000).toFixed(1)}KB; narrow with filter/kind/limit${options.fullOutputPath ? ` | full output: ${options.fullOutputPath}` : ''}]`;
    const kept = [];
    let used = byteLen(footerFor(lines.length)) + 1;
    for (const line of lines) {
        const cost = byteLen(line) + 1;
        if (used + cost > maxBytes)
            break;
        kept.push(line);
        used += cost;
    }
    if (kept.length === 0) {
        // Single pathological line: hard-slice it.
        kept.push(Buffer.from(lines[0] ?? '').subarray(0, Math.max(0, maxBytes - 200)).toString('utf8'));
    }
    return `${kept.join('\n')}\n${footerFor(lines.length - kept.length)}`;
}
/** Persist the full formatted output to `<repo>/.ast-graph/last/<command>.txt`; best-effort. */
function teeFullOutput(workspaceRoot, command, text) {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot)
        return undefined;
    try {
        const dir = path.join(workspaceRoot, '.ast-graph', 'last');
        if (!fs.existsSync(path.join(workspaceRoot, '.ast-graph')))
            return undefined;
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${command.replace(/[^a-z0-9_-]/gi, '_')}.txt`);
        fs.writeFileSync(file, text, 'utf8');
        return file;
    }
    catch {
        return undefined;
    }
}
/**
 * Render a compact, summary-first, byte-budgeted text view of an AST query payload for
 * agents (MCP `content[0].text` and CLI stdout).
 */
export function formatCompactCliOutput(command, data, queryArg = '', options = {}) {
    const maxBytes = options.maxBytes ?? INLINE_BYTE_BUDGET;
    const rec = (data ?? {});
    const isBatch = Array.isArray(rec.batchItems) || Array.isArray(rec.results) || Array.isArray(rec.outlines);
    if (isBatch) {
        const batchBudget = options.maxBytes ?? BATCH_INLINE_BYTE_BUDGET;
        const untruncated = formatCompactBody(command, data, queryArg, Number.MAX_SAFE_INTEGER);
        const fullOutputPath = options.tee === false || byteLen(untruncated) <= batchBudget
            ? undefined
            : teeFullOutput(rec.workspaceRoot, command, untruncated);
        return formatCompactBody(command, data, queryArg, batchBudget, fullOutputPath);
    }
    const untruncated = moveSummaryFirst(formatCompactBody(command, data, queryArg, Number.MAX_SAFE_INTEGER));
    if (byteLen(untruncated) <= maxBytes)
        return untruncated;
    const fullOutputPath = options.tee === false ? undefined : teeFullOutput(rec.workspaceRoot, command, untruncated);
    return enforceInlineSizeCap(untruncated, maxBytes, { fullOutputPath });
}
function formatBatch(items, repoPrefix, maxBytes, fullOutputPath) {
    const header = `${repoPrefix}[AST BATCH] ${items.length} targets`;
    const perItem = maxBytes >= Number.MAX_SAFE_INTEGER / 2
        ? Number.MAX_SAFE_INTEGER
        : Math.max(540, Math.floor((maxBytes - byteLen(header) - 40) / Math.max(1, items.length)));
    const parts = items.map((item, idx) => {
        const rendered = moveSummaryFirst(formatCompactBody(item.command, item.data, item.target, perItem));
        return enforceInlineSizeCap(`### [${idx + 1}/${items.length}] ${item.target}\n${rendered}`, perItem, {
            fullOutputPath,
        });
    });
    const joined = [header, ...parts].join('\n\n');
    if (maxBytes >= Number.MAX_SAFE_INTEGER / 2 || byteLen(joined) <= maxBytes) {
        return joined;
    }
    return enforceInlineSizeCap(joined, maxBytes, { fullOutputPath });
}
function formatCompactBody(command, data, queryArg = '', maxBytes = INLINE_BYTE_BUDGET, fullOutputPath) {
    const rec = (data ?? {});
    const repoPrefix = typeof rec.workspaceRoot === 'string' && rec.workspaceRoot
        ? `[repo=${path.basename(rec.workspaceRoot)}] `
        : '';
    if (Array.isArray(rec.batchItems)) {
        const items = rec.batchItems;
        return formatBatch(items.map((item) => ({ command, target: item.target, data: item.result })), repoPrefix, maxBytes, fullOutputPath);
    }
    if (Array.isArray(rec.results)) {
        const items = rec.results;
        return formatBatch(items.map((item, idx) => ({
            command,
            target: String(item.query ?? item.target ?? `#${idx + 1}`),
            data: item,
        })), repoPrefix, maxBytes, fullOutputPath);
    }
    if (Array.isArray(rec.outlines)) {
        const items = rec.outlines;
        return formatBatch(items.map((item, idx) => ({
            command: 'outline',
            target: String(item.filePath ?? item.query ?? `#${idx + 1}`),
            data: item,
        })), repoPrefix, maxBytes, fullOutputPath);
    }
    if (command === 'refs' || command === 'references') {
        const targetLabel = String(rec.target ?? queryArg);
        const resolvedSymbols = rec.resolvedSymbols ?? [];
        const writes = rec.writes ?? [];
        const reads = rec.reads ?? [];
        const refs = rec.references ?? [];
        const totalWrites = Number(rec.totalWritesCount ?? writes.length);
        const totalReads = Number(rec.totalReadsCount ?? reads.length);
        const totalRefs = Number(rec.totalReferencesCount ?? refs.length);
        const lines = [
            `${repoPrefix}[AST REFERENCES] target="${targetLabel}" (writes=${totalWrites}, reads=${totalReads}, otherRefs=${totalRefs})`,
        ];
        if (resolvedSymbols.length > 0) {
            lines.push(`Declarations (${Math.min(resolvedSymbols.length, 10)} shown of ${resolvedSymbols.length}):`);
            for (const sym of resolvedSymbols.slice(0, 10)) {
                lines.push(`  - ${sym.qualifiedName ?? sym.name} (${sym.kind}) -> ${sym.filePath}#L${sym.startLine}-L${sym.endLine} | ${oneLine(String(sym.signature ?? sym.name), 90)}`);
            }
        }
        else {
            lines.push('Declarations: none found');
            const didYouMean = rec.didYouMean ?? [];
            if (didYouMean.length > 0) {
                lines.push(`Did you mean: ${didYouMean
                    .slice(0, 5)
                    .map((s) => `${s.name} (${s.kind} at ${s.filePath}#L${s.startLine}-L${s.endLine})`)
                    .join(', ')}`);
            }
        }
        lines.push(`WRITES_PROPERTY (${Math.min(writes.length, 25)} shown of ${totalWrites}):`);
        for (const w of writes.slice(0, 25)) {
            lines.push(`  - [WRITE] ${w.callSiteFile}#L${w.callSiteLine} inside ${w.srcName} (${w.srcKind}, L${w.srcStartLine}-L${w.srcEndLine})`);
        }
        lines.push(`READS_PROPERTY (${Math.min(reads.length, 25)} shown of ${totalReads}):`);
        for (const r of reads.slice(0, 25)) {
            lines.push(`  - [READ]  ${r.callSiteFile}#L${r.callSiteLine} inside ${r.srcName} (${r.srcKind}, L${r.srcStartLine}-L${r.srcEndLine})`);
        }
        if (refs.length > 0) {
            lines.push(`Other References (${Math.min(refs.length, 15)} shown of ${totalRefs}):`);
            for (const ref of refs.slice(0, 15)) {
                lines.push(`  - [${ref.edgeKind}] ${ref.callSiteFile}#L${ref.callSiteLine} inside ${ref.srcName} (${ref.srcKind}, L${ref.srcStartLine}-L${ref.srcEndLine})`);
            }
        }
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`Target Property/Symbol: ${targetLabel} (writes=${totalWrites}, reads=${totalReads})`);
        if (resolvedSymbols[0]) {
            const top = resolvedSymbols[0];
            lines.push(`Primary Declaration: ${top.qualifiedName ?? top.name} (${top.kind}) at ${top.filePath}#L${top.startLine}-L${top.endLine}`);
        }
        if (writes.length > 0) {
            lines.push(`Write Sites: ${writes
                .slice(0, 8)
                .map((w) => `${w.callSiteFile}#L${w.callSiteLine} (${w.srcName})`)
                .join(', ')}`);
        }
        if (reads.length > 0) {
            lines.push(`Read Sites: ${reads
                .slice(0, 8)
                .map((r) => `${r.callSiteFile}#L${r.callSiteLine} (${r.srcName})`)
                .join(', ')}`);
        }
        const primaryFocus = writes[0] ?? reads[0];
        if (primaryFocus) {
            lines.push(`Recommended Action: view_file on ${primaryFocus.callSiteFile} with StartLine=${primaryFocus.srcStartLine}, EndLine=${primaryFocus.srcEndLine}`);
        }
        return lines.join('\n');
    }
    if (command === 'symbol') {
        if ('symbol' in rec) {
            const sym = rec.symbol;
            const callers = rec.callers ?? [];
            const callees = rec.callees ?? [];
            const coveringTests = rec.coveringTests ?? [];
            const matches = rec.matches ?? [];
            const totalCallers = Number(rec.totalCallersCount ?? callers.length);
            const totalCallees = Number(rec.totalCalleesCount ?? callees.length);
            const totalTests = Number(rec.totalCoveringTestsCount ?? coveringTests.length);
            const queryLabel = String(rec.query ?? queryArg);
            if (!sym) {
                const lines = [
                    `${repoPrefix}[AST SYMBOL] No exact symbol match for "${queryLabel}". Showing ${Math.min(matches.length, 25)} closest suggestions:`,
                ];
                for (const m of matches.slice(0, 25)) {
                    lines.push(`  - ${m.name} (${m.kind}${m.exported ? ', exported' : ''}) -> ${m.filePath}#L${m.startLine}-L${m.endLine} | ${oneLine(String(m.signature ?? m.name), 90)}`);
                }
                const top = matches[0];
                lines.push('');
                lines.push(SUMMARY_MARKER);
                lines.push(`Query: "${queryLabel}" (No exact match; ${matches.length} symbol suggestions above)`);
                if (top) {
                    lines.push(`Top Suggestion: ${top.name} (${top.kind}) at ${top.filePath}#L${top.startLine}-L${top.endLine}`);
                    lines.push(`Recommended Action: view_file on ${top.filePath} with StartLine=${top.startLine}, EndLine=${top.endLine}`);
                }
                else {
                    lines.push('Recommended Action: Run `ast_outline` or `ast_search`');
                }
                return lines.join('\n');
            }
            const lines = [
                `${repoPrefix}[AST SYMBOL] ${sym.name} (${sym.kind}${sym.exported ? ', exported' : ''})`,
                `Location: ${sym.filePath}#L${sym.startLine}-L${sym.endLine} (${sym.packageName})`,
                `Signature: ${oneLine(String(sym.signature ?? sym.name), 120)}`,
            ];
            if (sym.docstring) {
                lines.push(`Doc: ${oneLine(String(sym.docstring), 120)}`);
            }
            lines.push(`Callers (${Math.min(callers.length, 15)} shown of ${totalCallers}):`);
            for (const c of callers.slice(0, 15)) {
                const callerName = c.srcName ?? c.name;
                const callerKind = c.srcKind ?? c.kind;
                const callerFile = c.srcFilePath ?? c.filePath;
                const callerLine = c.srcLine ?? c.startLine;
                lines.push(`  - ${callerName} (${callerKind}) -> ${callerFile}#L${callerLine} (callSite L${c.callSiteLine ?? callerLine})`);
            }
            lines.push(`Callees (${Math.min(callees.length, 15)} shown of ${totalCallees}):`);
            for (const c of callees.slice(0, 15)) {
                const calleeName = c.dstName ?? c.name;
                const calleeKind = c.dstKind ?? c.kind;
                const calleeFile = c.dstFilePath ?? c.filePath;
                const calleeLine = c.dstLine ?? c.startLine;
                lines.push(`  - ${calleeName} (${calleeKind}) -> ${calleeFile}#L${calleeLine} (callSite L${c.callSiteLine ?? calleeLine})`);
            }
            lines.push(`Covering Tests (${Math.min(coveringTests.length, 10)} shown of ${totalTests}):`);
            for (const t of coveringTests.slice(0, 10)) {
                const testKind = t.testKind ?? t.kind;
                const testName = t.testName ?? t.name;
                lines.push(`  - [${testKind}] ${testName} -> ${t.filePath}#L${t.startLine}-L${t.endLine}`);
            }
            lines.push('');
            lines.push(SUMMARY_MARKER);
            lines.push(`Target Symbol: ${sym.name} (${sym.kind})`);
            lines.push(`Exact Location: ${sym.filePath}#L${sym.startLine}-L${sym.endLine}`);
            lines.push(`Signature: ${oneLine(String(sym.signature ?? sym.name), 120)}`);
            const symSpan = Number(sym.endLine) - Number(sym.startLine);
            if (symSpan > 800) {
                const cappedEnd = Number(sym.startLine) + 799;
                lines.push(`Recommended Action: view_file on ${sym.filePath} with StartLine=${sym.startLine}, EndLine=${cappedEnd} (${sym.name} spans ${symSpan + 1} lines; read up to 800 contiguous lines or use ast_outline with filter on ${sym.filePath} to jump to inner handlers)`);
            }
            else {
                lines.push(`Recommended Action: view_file on ${sym.filePath} with StartLine=${sym.startLine}, EndLine=${sym.endLine}`);
            }
            const guardrails = rec.intentGuardrails;
            for (const gl of formatIntentGuardrailsLines(guardrails)) {
                lines.push(gl);
            }
            return lines.join('\n');
        }
    }
    if (command === 'outline') {
        const resolvedFilePath = typeof rec.filePath === 'string' && rec.filePath.length > 0 ? rec.filePath : null;
        const filePath = resolvedFilePath ?? String(rec.query ?? queryArg);
        const symbols = rec.symbols ?? [];
        const candidateFiles = rec.candidateFiles ?? [];
        const totalSymbols = Number(rec.totalSymbolsInFile ?? rec.totalSymbols ?? symbols.length);
        const matchedCount = Number(rec.matchedSymbolsCount ?? symbols.length);
        const lines = [
            resolvedFilePath
                ? `${repoPrefix}[AST FILE OUTLINE] ${filePath} (${symbols.length} shown of ${matchedCount} matched / ${totalSymbols} total symbols in ${rec.lineCount ?? '?'} lines)`
                : `${repoPrefix}[AST FILE OUTLINE] "${filePath}" (FILE NOT INDEXED — 0 symbols)`,
        ];
        // The file path is printed once in the header; detail lines carry only spans.
        // Compact signatures when a monolith has >25 symbols so more spans fit inline without spilling to outline.txt.
        const sigLimit = symbols.length > 25 ? 44 : 80;
        for (const s of symbols) {
            const sig = oneLine(String(s.signature ?? s.name), sigLimit);
            const sigPart = sig && sig !== String(s.name) ? ` :: ${sig}` : '';
            lines.push(`  L${s.startLine}-L${s.endLine} [${s.kind}${s.exported ? ' exp' : ''}] ${s.name}${sigPart}`);
        }
        if (!resolvedFilePath) {
            if (candidateFiles.length > 0) {
                lines.push(`  NOT INDEXED: No exact file match for "${filePath}". Closest indexed files: ${candidateFiles.slice(0, 8).join(', ')}`);
            }
            else {
                lines.push(`  NOT INDEXED: "${filePath}" has no symbols in the graph. If the file exists, run ast_sync with paths=["${filePath}"] (or check the workspace), then retry.`);
            }
        }
        else if (symbols.length === 0 && totalSymbols > 0) {
            lines.push(`  ${totalSymbols} symbols exist in ${filePath} but none matched the filter/kind; broaden or omit them.`);
        }
        else if (symbols.length === 0) {
            lines.push(`  NOT INDEXED: "${filePath}" has no symbols in the graph. If the file exists, run ast_sync with paths=["${filePath}"] (or check the workspace), then retry.`);
        }
        const first = symbols[0];
        lines.push('');
        lines.push(SUMMARY_MARKER);
        if (!resolvedFilePath) {
            lines.push(`File Outline: "${filePath}" (NOT INDEXED)`);
            if (candidateFiles.length > 0) {
                lines.push(`Closest Indexed Files: ${candidateFiles.slice(0, 5).join(', ')}`);
                lines.push(`Recommended Action: Retry ast_outline with filePath="${candidateFiles[0]}" or run ast_sync if "${filePath}" was recently created`);
            }
            else {
                lines.push(`Recommended Action: Run ast_sync with paths=["${filePath}"]`);
            }
            return lines.join('\n');
        }
        lines.push(`File Outline: ${filePath} (${matchedCount}/${totalSymbols} symbols matched)`);
        const isCompactBatchItem = maxBytes < INLINE_BYTE_BUDGET;
        if (symbols.length > 0) {
            const keySpans = symbols
                .slice(0, isCompactBatchItem ? 5 : 8)
                .map((s) => `${s.name} (${s.kind} #L${s.startLine}-L${s.endLine})`)
                .join(', ');
            lines.push(`Key Spans: ${keySpans}`);
        }
        if (first) {
            if (!isCompactBatchItem) {
                lines.push(`First Matched Symbol: ${first.name} (${first.kind}) at ${filePath}#L${first.startLine}-L${first.endLine}`);
            }
            const firstSpan = Number(first.endLine) - Number(first.startLine);
            if (firstSpan > 800) {
                const boundedChild = symbols.find((s) => s !== first && Number(s.endLine) - Number(s.startLine) <= 250);
                if (boundedChild) {
                    lines.push(`Recommended Action: view_file on ${filePath} with StartLine=${boundedChild.startLine}, EndLine=${boundedChild.endLine} (${first.name} spans ${firstSpan + 1} lines; read bounded inner spans or up to 800 contiguous lines)`);
                }
                else {
                    const cappedEnd = Number(first.startLine) + 799;
                    lines.push(`Recommended Action: view_file on ${filePath} with StartLine=${first.startLine}, EndLine=${cappedEnd} (${first.name} spans ${firstSpan + 1} lines; read up to 800 contiguous lines or narrow with filter)`);
                }
            }
            else {
                lines.push(`Recommended Action: view_file on ${filePath} with StartLine=${first.startLine}, EndLine=${first.endLine}`);
            }
        }
        else {
            lines.push('Recommended Action: Try a broader --filter or omit --kind');
        }
        return lines.join('\n');
    }
    if (command === 'search' || (command === 'symbol' && 'matches' in rec && !('symbol' in rec))) {
        const matches = rec.matches ?? [];
        const q = String(rec.query ?? queryArg);
        const lines = [
            `${repoPrefix}[AST SEARCH] query="${q}"${rec.kind ? ` kind=${rec.kind}` : ''} (${matches.length} matches)`,
        ];
        // Group by file (first-appearance order preserves rank) so each path prints once.
        const byFile = new Map();
        for (const m of matches) {
            const key = String(m.filePath);
            if (!byFile.has(key))
                byFile.set(key, []);
            byFile.get(key).push(m);
        }
        for (const [file, group] of byFile) {
            lines.push(`  ${file}`);
            for (const m of group) {
                lines.push(`    L${m.startLine}-L${m.endLine} ${m.name} (${m.kind}${m.exported ? ', exp' : ''}) | ${oneLine(String(m.signature ?? m.name), 80)}`);
            }
        }
        const didYouMean = rec.didYouMean ?? [];
        const availableKinds = rec.availableKinds ?? [];
        const looksLikeLiteral = /\s|["'`<>{}()=;,]/.test(q.trim());
        if (matches.length === 0 && looksLikeLiteral) {
            lines.push(`  No symbol matches "${q}". It looks like a string literal / UI copy / log text, which is not indexed as a symbol: use grep -rn (or rg) for literals.`);
        }
        if (matches.length === 0 && rec.kind && availableKinds.length > 0) {
            lines.push(`  Kinds present in this repo: ${availableKinds
                .slice(0, 20)
                .map((k) => `${k.kind}(${k.count})`)
                .join(', ')}`);
        }
        if (matches.length === 0 && didYouMean.length > 0 && !looksLikeLiteral) {
            lines.push(`  Did you mean: ${didYouMean
                .slice(0, 6)
                .map((s) => `${s.name} (${s.kind} at ${s.filePath}#L${s.startLine}-L${s.endLine})`)
                .join(', ')}`);
        }
        const top = matches[0];
        const bestSuggestion = !top && !looksLikeLiteral ? didYouMean[0] : undefined;
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`Search Query: "${q}" (${matches.length} matches${byFile.size > 1 ? ` across ${byFile.size} files` : ''})`);
        if (top) {
            lines.push(`Top Match: ${top.name} (${top.kind}) at ${top.filePath}#L${top.startLine}-L${top.endLine}`);
            lines.push(`Recommended Action: view_file on ${top.filePath} with StartLine=${top.startLine}, EndLine=${top.endLine}`);
        }
        else if (bestSuggestion) {
            lines.push(`Closest Suggestion: ${bestSuggestion.name} (${bestSuggestion.kind}) at ${bestSuggestion.filePath}#L${bestSuggestion.startLine}-L${bestSuggestion.endLine}`);
            lines.push(`Recommended Action: Retry with "${bestSuggestion.name}" or view_file on ${bestSuggestion.filePath} with StartLine=${bestSuggestion.startLine}, EndLine=${bestSuggestion.endLine}`);
        }
        else if (looksLikeLiteral) {
            lines.push(`Recommended Action: grep -rn ${JSON.stringify(q)} (literal text is not a symbol)`);
        }
        else {
            lines.push('Recommended Action: Try `ast_outline` on a target file');
        }
        return lines.join('\n');
    }
    if (command === 'blast-radius') {
        const resolvedSymbols = rec.resolvedSymbols ?? [];
        const impactedNodes = rec.impactedNodes ?? [];
        const impactedFiles = rec.impactedFiles ?? [];
        const impactedPackages = rec.impactedPackages ?? [];
        const recommendedTests = rec.recommendedTests ?? [];
        const didYouMean = rec.didYouMean ?? [];
        const vitestCmd = String(rec.vitestCommand ?? 'npm test');
        const focal = resolvedSymbols[0];
        const lines = [
            `${repoPrefix}[AST BLAST RADIUS] target="${String(rec.target ?? queryArg)}" (maxHops=${rec.maxHops ?? 3}, impactedNodes=${impactedNodes.length}, impactedFiles=${impactedFiles.length})`,
        ];
        if (focal) {
            lines.push(`Resolved Target: ${focal.name} (${focal.kind}) -> ${focal.filePath}#L${focal.startLine}-L${focal.endLine}`);
        }
        else if (didYouMean.length > 0) {
            lines.push(`Did you mean: ${didYouMean
                .slice(0, 5)
                .map((s) => `${s.name} (${s.kind} at ${s.filePath}#L${s.startLine}-L${s.endLine})`)
                .join(', ')}`);
        }
        lines.push(`Impacted Packages (${impactedPackages.length}): ${impactedPackages.join(', ') || 'none'}`);
        lines.push(`Impacted Symbols (${Math.min(impactedNodes.length, 30)} shown of ${impactedNodes.length}):`);
        for (const item of impactedNodes.slice(0, 30)) {
            lines.push(`  [hop ${item.hopDistance ?? 1} via ${item.viaEdgeKind}] ${item.name} (${item.kind}) -> ${item.filePath}#L${item.startLine}-L${item.endLine}`);
        }
        const testFiles = recommendedTests.map((t) => String(t.testFilePath));
        lines.push(`Covering Test Files (${testFiles.length}): ${testFiles.join(', ') || 'none'}`);
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`Blast Radius Target: ${String(rec.target ?? queryArg)} (${impactedNodes.length} impacted symbols across ${impactedFiles.length} files)`);
        if (focal) {
            lines.push(`Target Location: ${focal.filePath}#L${focal.startLine}-L${focal.endLine}`);
        }
        lines.push(`Impacted Packages: ${impactedPackages.join(', ') || 'none'}`);
        lines.push(`Recommended Test Command: ${vitestCmd}`);
        const guardrails = rec.intentGuardrails;
        for (const gl of formatIntentGuardrailsLines(guardrails)) {
            lines.push(gl);
        }
        return lines.join('\n');
    }
    if (command === 'features') {
        const hasOverlay = Boolean(rec.hasOverlay);
        const overlayPath = String(rec.overlayPath ?? '.intent-graph/overlay.json');
        if (!hasOverlay) {
            return [
                `${repoPrefix}[AST FEATURES] No intent overlay found at ${overlayPath}.`,
                '',
                SUMMARY_MARKER,
                `Overlay Status: not initialized (${overlayPath})`,
                `Recommended Action: Run \`capture\` to extract recent session intents for this repo, then save User Features + Rules to ${overlayPath}.`,
            ].join('\n');
        }
        const features = rec.features ?? [];
        const activeTotal = Number(rec.activeRuleCount ?? 0);
        const supTotal = Number(rec.supersededRuleCount ?? 0);
        const lines = [
            `${repoPrefix}[AST FEATURES] ${features.length} user features (${activeTotal} active rules, ${supTotal} superseded) from ${overlayPath}`,
        ];
        for (const f of features) {
            const rules = f.rules ?? [];
            const tests = f.coveringTests ?? [];
            lines.push(`  [${String(f.updatedAt || 'undated')}] ${String(f.name)} (${String(f.id)}) — ${String(f.summary ?? '')}`);
            lines.push(`    Rules: ${Number(f.activeRuleCount ?? 0)} active, ${Number(f.supersededRuleCount ?? 0)} superseded | Anchors: ${Number(f.resolvedSymbolCount ?? 0)}/${Number(f.declaredSymbolCount ?? 0)} symbols resolved | Tests: ${tests.slice(0, 3).join(', ') || 'none'}`);
            for (const r of rules.slice(0, 5)) {
                const tag = r.status === 'superseded' ? 'REJECTED/SUPERSEDED' : 'RULE';
                lines.push(`    - [${tag} · ${String(r.updatedAt || '')}] ${String(r.title)}`);
            }
        }
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`User Features: ${features.length} (${activeTotal} active rules, ${supTotal} superseded)`);
        lines.push(`Freshest Features: ${features
            .slice(0, 4)
            .map((f) => `${String(f.name)} (${String(f.updatedAt || 'undated')})`)
            .join(', ')}`);
        lines.push(`Overlay File: ${overlayPath}`);
        return lines.join('\n');
    }
    if (command === 'drift') {
        const hasOverlay = Boolean(rec.hasOverlay);
        const overlayPath = String(rec.overlayPath ?? '.intent-graph/overlay.json');
        if (!hasOverlay) {
            return [
                `${repoPrefix}[AST DRIFT] No intent overlay found at ${overlayPath}.`,
                '',
                SUMMARY_MARKER,
                `Drift Status: no overlay (${overlayPath})`,
            ].join('\n');
        }
        const orphaned = rec.orphanedAnchors ?? [];
        const unprotected = rec.unprotectedRules ?? [];
        const stale = rec.staleRules ?? [];
        const checked = Number(rec.checkedRuleCount ?? 0);
        const lines = [
            `${repoPrefix}[AST DRIFT] checked ${checked} active rules -> ${orphaned.length} orphaned, ${unprotected.length} unprotected, ${stale.length} freshness-stale`,
        ];
        if (orphaned.length > 0) {
            lines.push('Orphaned Anchors (symbol/file missing from ast.db):');
            for (const o of orphaned.slice(0, 10)) {
                lines.push(`  - [${String(o.featureName)}] ${String(o.ruleTitle)} -> missing ${String(o.anchorKind)} "${String(o.anchor)}"`);
            }
        }
        if (unprotected.length > 0) {
            lines.push('Unprotected Rules (no covering tests found):');
            for (const u of unprotected.slice(0, 10)) {
                lines.push(`  - [${String(u.featureName)}] ${String(u.ruleTitle)} (${String(u.updatedAt || 'undated')})`);
            }
        }
        if (stale.length > 0) {
            lines.push('Freshness Drift (code changed after rule updatedAt):');
            for (const s of stale.slice(0, 10)) {
                lines.push(`  - [${String(s.featureName)}] ${String(s.ruleTitle)} (rule ${String(s.ruleUpdatedAt)}, ${String(s.filePath)} edited ${String(s.fileModifiedAt)}, +${Number(s.lagHours ?? 0)}h)`);
            }
        }
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`Drift Status: ${Boolean(rec.clean) ? 'CLEAN' : 'ISSUES FOUND'} (checked=${checked}, orphaned=${orphaned.length}, unprotected=${unprotected.length}, stale=${stale.length})`);
        lines.push(`Overlay File: ${overlayPath}`);
        return lines.join('\n');
    }
    if (command === 'capture') {
        const sessions = rec.sessions ?? [];
        const scanned = Number(rec.scannedCount ?? 0);
        const noise = Number(rec.filteredNoiseCount ?? 0);
        const lines = [
            `${repoPrefix}[AST CAPTURE] ${sessions.length} verified repo sessions (scanned=${scanned}, filteredNoise=${noise})`,
        ];
        for (const s of sessions.slice(0, 15)) {
            const files = s.filesTouched ?? [];
            const feats = s.matchedFeatures ?? [];
            lines.push(`  [${String(s.date)}] ${String(s.sessionId).slice(0, 8)} (${Number(s.promptCount ?? 0)} prompts, ${files.length} files, ${String(s.provenance)}): "${oneLine(String(s.firstPrompt ?? ''), 95)}"`);
            if (feats.length > 0 || files.length > 0) {
                lines.push(`    Features: ${feats.join(', ') || 'unmapped'} | Files: ${files.slice(0, 4).join(', ')}${files.length > 4 ? ` +${files.length - 4}` : ''}`);
            }
        }
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`Captured Sessions: ${sessions.length} verified (filtered ${noise} non-workspace/hook-noise sessions)`);
        lines.push(`Recommended Action: Distill session prompts + touched symbols into .intent-graph/overlay.json`);
        return lines.join('\n');
    }
    if (command === 'tests-for') {
        const resolvedSymbols = rec.resolvedSymbols ?? [];
        const testFiles = rec.testFiles ?? [];
        const directTests = rec.directTests ?? [];
        const transitiveTests = rec.transitiveTests ?? [];
        const vitestCmd = String(rec.vitestCommand ?? 'npm test');
        const lines = [
            `${repoPrefix}[AST TESTS FOR] target="${String(rec.target ?? queryArg)}" (${testFiles.length} test files, ${directTests.length} direct, ${transitiveTests.length} transitive)`,
            `Test Files: ${testFiles.join(', ') || 'none'}`,
        ];
        if (resolvedSymbols.length > 0) {
            lines.push(`Resolved Symbols (${Math.min(resolvedSymbols.length, 8)} shown): ${resolvedSymbols
                .slice(0, 8)
                .map((s) => `${s.name} (${s.kind} #L${s.startLine}-L${s.endLine})`)
                .join(', ')}`);
        }
        lines.push(`Direct Tests (${Math.min(directTests.length, 20)} shown of ${directTests.length}):`);
        for (const t of directTests.slice(0, 20)) {
            lines.push(`  - [${t.kind}] ${t.name} -> ${t.filePath}#L${t.startLine}-L${t.endLine}`);
        }
        if (transitiveTests.length > 0) {
            lines.push(`Transitive Tests (${Math.min(transitiveTests.length, 8)} shown of ${transitiveTests.length}):`);
            for (const t of transitiveTests.slice(0, 8)) {
                lines.push(`  - [${t.kind}] ${t.name} -> ${t.filePath}#L${t.startLine}-L${t.endLine}`);
            }
        }
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`Target: ${String(rec.target ?? queryArg)} (${testFiles.length} covering test files)`);
        lines.push(`Test Files: ${testFiles.join(', ') || 'none'}`);
        lines.push(`Recommended Test Command: ${vitestCmd}`);
        return lines.join('\n');
    }
    if (command === 'callers' || command === 'callees') {
        const sym = rec.resolvedSymbol;
        const list = rec[command] ?? [];
        const total = Number((command === 'callers' ? rec.totalCallersCount : rec.totalCalleesCount) ?? list.length);
        const lines = [
            `${repoPrefix}[AST ${command.toUpperCase()}] symbol="${String(rec.symbol ?? queryArg)}" (${Math.min(list.length, 35)} shown of ${total})`,
        ];
        for (const item of list.slice(0, 35)) {
            const name = command === 'callers' ? item.srcName : item.dstName;
            const kind = command === 'callers' ? item.srcKind : item.dstKind;
            const file = command === 'callers' ? item.srcFilePath : item.dstFilePath;
            const line = command === 'callers' ? item.srcLine : item.dstLine;
            lines.push(`  - ${name} (${kind}) -> ${file}#L${line} (callSite L${item.callSiteLine ?? line})`);
        }
        lines.push('');
        lines.push(SUMMARY_MARKER);
        if (sym) {
            lines.push(`Target Symbol: ${sym.name} (${sym.kind}) at ${sym.filePath}#L${sym.startLine}-L${sym.endLine}`);
        }
        else {
            lines.push(`Target Symbol: ${String(rec.symbol ?? queryArg)} (unresolved)`);
        }
        lines.push(`Total ${command}: ${total}`);
        return lines.join('\n');
    }
    if (command === 'lineage') {
        const focalNodes = rec.focalNodes ?? [];
        const validators = rec.validators ?? [];
        const emitters = rec.emitters ?? [];
        const routesHandled = rec.routesHandled ?? [];
        const endpointClients = rec.endpointClients ?? [];
        const infraProvisions = rec.infraProvisions ?? [];
        const downstreamConsumers = rec.downstreamConsumers ?? [];
        const focal = focalNodes[0];
        const lines = [`${repoPrefix}[AST LINEAGE] target="${String(rec.target ?? queryArg)}"`];
        if (focal) {
            lines.push(`Focal Symbol: ${focal.name} (${focal.kind}) -> ${focal.filePath}#L${focal.startLine}-L${focal.endLine}`);
        }
        const addEdges = (label, items) => {
            if (items.length === 0)
                return;
            lines.push(`${label} (${Math.min(items.length, 8)} shown of ${items.length}):`);
            for (const e of items.slice(0, 8)) {
                lines.push(`  - ${e.srcName} -> ${e.dstName} [${e.edgeKind}] (${e.callSiteFile}#L${e.callSiteLine})`);
            }
        };
        addEdges('Validators', validators);
        addEdges('Emitters', emitters);
        addEdges('Routes Handled', routesHandled);
        addEdges('Endpoint Clients', endpointClients);
        addEdges('Infra Provisions', infraProvisions);
        addEdges('Downstream Consumers', downstreamConsumers);
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`Lineage Target: ${String(rec.target ?? queryArg)} (validators=${validators.length}, routes=${routesHandled.length}, clients=${endpointClients.length}, infra=${infraProvisions.length}, consumers=${downstreamConsumers.length})`);
        if (focal) {
            lines.push(`Root Location: ${focal.filePath}#L${focal.startLine}-L${focal.endLine}`);
        }
        return lines.join('\n');
    }
    if (command === 'path') {
        const steps = rec.path ?? [];
        const lines = [
            `${repoPrefix}[AST SHORTEST PATH] from="${String(rec.fromTarget ?? '')}" to="${String(rec.toTarget ?? '')}" (found=${Boolean(rec.found)}, hops=${rec.hopCount ?? steps.length})`,
        ];
        for (let i = 0; i < steps.length; i++) {
            const s = steps[i];
            lines.push(`  ${i + 1}. ${s.fromName} (${s.fromFile}) --[${s.edgeKind}]--> ${s.toName} (${s.toFile}#L${s.line})`);
        }
        lines.push('');
        lines.push(SUMMARY_MARKER);
        lines.push(`Shortest Path: ${String(rec.fromTarget ?? '')} -> ${String(rec.toTarget ?? '')} (found=${Boolean(rec.found)}, hops=${rec.hopCount ?? steps.length})`);
        return lines.join('\n');
    }
    return JSON.stringify(data, null, 2);
}
function getPositionalArgs(args) {
    const positionals = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith('--')) {
            if ((arg === '--depth' ||
                arg === '--hops' ||
                arg === '--kind' ||
                arg === '--limit' ||
                arg === '--filter' ||
                arg === '--format' ||
                arg === '--db' ||
                arg === '--workspace' ||
                arg === '--brain-dir' ||
                arg === '--stale-hours' ||
                arg === '--target' ||
                arg === '--out') &&
                i + 1 < args.length) {
                i++;
            }
            continue;
        }
        positionals.push(arg);
    }
    return positionals;
}
function isExistingDirectory(dir) {
    try {
        return fs.statSync(dir).isDirectory();
    }
    catch {
        return false;
    }
}
export async function executeCliCommand(rawArgs, options) {
    const positionals = getPositionalArgs(rawArgs);
    const command = (positionals[0] ?? 'status').toLowerCase();
    const rawTargets = positionals
        .slice(1)
        .flatMap((t) => (command === 'path' ? [t] : t.split(',')))
        .map((t) => t.trim())
        .filter(Boolean);
    const primaryTarget = rawTargets[0] ?? '';
    const rawJson = rawArgs.includes('--raw-json') || rawArgs.includes('--json');
    const workspaceFlag = parseFlagValue(rawArgs, '--workspace');
    const rawWorkspace = options?.workspaceRoot ??
        workspaceFlag ??
        (command === 'assess' && primaryTarget ? primaryTarget : process.cwd());
    const workspaceRoot = canonicalizeWorkspaceRoot(rawWorkspace);
    // Never create `.ast-graph/` (and its parent directories) for a path that does not exist, e.g. a
    // worktree that was already removed: fail loudly instead of returning a phantom empty index.
    if (!isExistingDirectory(workspaceRoot)) {
        const message = `WORKSPACE_NOT_FOUND: "${rawWorkspace}" is not an existing directory. Pass --workspace <repo-or-worktree-root> (see \`git worktree list\`).`;
        return {
            exitCode: 2,
            output: rawJson ? JSON.stringify({ error: 'WORKSPACE_NOT_FOUND', workspace: rawWorkspace, message }, null, 2) : message,
            data: { error: 'WORKSPACE_NOT_FOUND', workspace: rawWorkspace },
        };
    }
    const dbFlag = parseFlagValue(rawArgs, '--db');
    const isRegistryCleanup = command === 'prune' || command === 'cleanup-worktree';
    if (!isRegistryCleanup && !options?.dbPath && !dbFlag && isUnindexableSystemDir(workspaceRoot)) {
        const message = `INVALID_WORKSPACE: "${workspaceRoot}" is a system/root directory and cannot be indexed. Pass --workspace <repo-or-worktree-root>.`;
        return {
            exitCode: 2,
            output: rawJson ? JSON.stringify({ error: 'INVALID_WORKSPACE', workspace: workspaceRoot, message }, null, 2) : message,
            data: { error: 'INVALID_WORKSPACE', workspace: workspaceRoot },
        };
    }
    const dbPath = options?.dbPath ??
        (dbFlag ? path.resolve(workspaceRoot, dbFlag) : path.join(workspaceRoot, '.ast-graph', 'ast.db'));
    const useDaemon = options?.useDaemon === true && !dbFlag && !workspaceFlag;
    const host = options?.daemonHost ?? DEFAULT_HOST;
    const port = options?.daemonPort ?? DEFAULT_PORT;
    const formatOut = (cmd, payload) => {
        if (rawJson)
            return JSON.stringify(payload, null, 2);
        // Ensure workspaceRoot is present so the formatter can tag the repo and tee full output.
        const withRoot = payload && typeof payload === 'object' && !Array.isArray(payload) && !('workspaceRoot' in payload)
            ? { workspaceRoot, ...payload }
            : payload;
        return formatCompactCliOutput(cmd, withRoot, primaryTarget);
    };
    if (command === 'assess') {
        const manifest = assessWorkspace(workspaceRoot);
        return {
            exitCode: 0,
            output: JSON.stringify(manifest, null, 2),
            data: manifest,
        };
    }
    if (command === 'prune' || command === 'cleanup-worktree') {
        const cleanedPaths = [];
        for (const rawTarget of rawTargets) {
            const targetRoot = path.resolve(workspaceRoot, rawTarget);
            const targetAstDir = path.join(targetRoot, '.ast-graph');
            if (fs.existsSync(targetAstDir)) {
                fs.rmSync(targetAstDir, { recursive: true, force: true });
                cleanedPaths.push(targetRoot);
            }
            unregisterWorkspaceFromGlobalRegistry(targetRoot);
        }
        const registry = pruneGlobalRegistry();
        const data = { cleanedPaths, registry };
        return {
            exitCode: 0,
            output: JSON.stringify(data, null, 2),
            data,
        };
    }
    // Try daemon first if allowed and command is supported over HTTP (for single-target queries)
    if (useDaemon && rawTargets.length <= 1) {
        if (command === 'status') {
            const daemonHealth = await fetchDaemonJson('GET', '/health', undefined, host, port);
            if (daemonHealth) {
                const output = JSON.stringify({ mode: 'daemon', ...daemonHealth }, null, 2);
                return { exitCode: 0, output, data: daemonHealth };
            }
        }
        else if (command === 'symbol') {
            const query = primaryTarget;
            const kind = parseFlagValue(rawArgs, '--kind') ?? '';
            const limit = parseFlagValue(rawArgs, '--limit') ?? '20';
            const params = { q: query, limit };
            if (kind)
                params.kind = kind;
            const qs = new URLSearchParams(params).toString();
            const res = await fetchDaemonJson('GET', `/symbol?${qs}`, undefined, host, port);
            if (res) {
                return { exitCode: 0, output: formatOut('symbol', res), data: res };
            }
        }
        else if (command === 'refs' || command === 'references') {
            const target = primaryTarget;
            const limit = parseFlagValue(rawArgs, '--limit') ?? '25';
            const qs = new URLSearchParams({ q: target, limit }).toString();
            const res = await fetchDaemonJson('GET', `/refs?${qs}`, undefined, host, port);
            if (res) {
                return { exitCode: 0, output: formatOut('refs', res), data: res };
            }
        }
        else if (command === 'outline') {
            const file = primaryTarget;
            const filter = parseFlagValue(rawArgs, '--filter') ?? '';
            const kind = parseFlagValue(rawArgs, '--kind') ?? '';
            const limit = parseFlagValue(rawArgs, '--limit') ?? '40';
            const exported = rawArgs.includes('--exported') || rawArgs.includes('--exported-only');
            const params = { file, limit };
            if (filter)
                params.filter = filter;
            if (kind)
                params.kind = kind;
            if (exported)
                params.exported = 'true';
            const qs = new URLSearchParams(params).toString();
            const res = await fetchDaemonJson('GET', `/outline?${qs}`, undefined, host, port);
            if (res) {
                return { exitCode: 0, output: formatOut('outline', res), data: res };
            }
        }
        else if (command === 'search') {
            const query = primaryTarget;
            const kind = parseFlagValue(rawArgs, '--kind') ?? '';
            const limit = parseFlagValue(rawArgs, '--limit') ?? '15';
            const params = { q: query, limit };
            if (kind)
                params.kind = kind;
            const qs = new URLSearchParams(params).toString();
            const res = await fetchDaemonJson('GET', `/search?${qs}`, undefined, host, port);
            if (res) {
                return { exitCode: 0, output: formatOut('search', res), data: res };
            }
        }
        else if (command === 'blast-radius' || command === 'blast') {
            const target = primaryTarget;
            const hops = parseFlagValue(rawArgs, '--depth') ?? parseFlagValue(rawArgs, '--hops') ?? '3';
            const qs = new URLSearchParams({ target, hops }).toString();
            const res = await fetchDaemonJson('GET', `/blast-radius?${qs}`, undefined, host, port);
            if (res) {
                return { exitCode: 0, output: formatOut('blast-radius', res), data: res };
            }
        }
        else if (command === 'tests-for' || command === 'tests') {
            const target = primaryTarget;
            const qs = new URLSearchParams({ target }).toString();
            const res = await fetchDaemonJson('GET', `/tests-for?${qs}`, undefined, host, port);
            if (res) {
                return { exitCode: 0, output: formatOut('tests-for', res), data: res };
            }
        }
        else if (command === 'lineage') {
            const target = primaryTarget;
            const qs = new URLSearchParams({ target }).toString();
            const res = await fetchDaemonJson('GET', `/lineage?${qs}`, undefined, host, port);
            if (res) {
                return { exitCode: 0, output: formatOut('lineage', res), data: res };
            }
        }
        else if (command === 'path') {
            const from = positionals[1] ?? '';
            const to = positionals[2] ?? '';
            const hops = parseFlagValue(rawArgs, '--depth') ?? parseFlagValue(rawArgs, '--hops') ?? '6';
            const qs = new URLSearchParams({ from, to, hops }).toString();
            const res = await fetchDaemonJson('GET', `/path?${qs}`, undefined, host, port);
            if (res) {
                return { exitCode: 0, output: formatOut('path', res), data: res };
            }
        }
    }
    if (command === 'sync') {
        const isBackground = rawArgs.includes('--background') || process.env.AST_GRAPH_BACKGROUND_SYNC === '1';
        const globalLockPath = globalSyncLockPath();
        let globalLock = null;
        if (isBackground) {
            globalLock = tryAcquireLockFile(globalLockPath);
            if (!globalLock) {
                const owner = activeLockOwner(globalLockPath);
                const data = {
                    sync: {
                        mode: 'skipped',
                        reason: 'global_sync_busy',
                        lockedBy: owner ? { pid: owner.pid, startedAt: owner.startedAt } : undefined,
                    },
                };
                return { exitCode: 0, output: JSON.stringify(data, null, 2), data };
            }
        }
        try {
            return await withSqliteBusyRetry(async () => {
                const syncDb = new AstGraphDatabase(dbPath);
                try {
                    const { AstGraphIndexer } = await import('./indexer.js');
                    const indexer = new AstGraphIndexer(workspaceRoot, syncDb);
                    const force = rawArgs.includes('--force') || rawArgs.includes('--full');
                    const targetPaths = [];
                    for (let i = 0; i < rawArgs.length; i += 1) {
                        if (rawArgs[i] === '--target' && i + 1 < rawArgs.length) {
                            const val = rawArgs[i + 1].trim();
                            if (val && !val.startsWith('--')) {
                                targetPaths.push(val);
                                i += 1;
                            }
                        }
                    }
                    const exportSnapshots = rawArgs.includes('--export') && !rawArgs.includes('--no-export');
                    const onHeartbeat = globalLock ? () => globalLock.heartbeat() : undefined;
                    try {
                        let syncResult;
                        if (targetPaths.length > 0 && !force) {
                            if (syncDb.getCounts().files === 0) {
                                indexer.syncWorkspace({ full: true, exportSnapshots, onHeartbeat });
                            }
                            syncResult = indexer.syncWorkspace({
                                full: false,
                                targetPaths,
                                exportSnapshots,
                                onHeartbeat,
                            });
                        }
                        else {
                            syncResult =
                                !force && !exportSnapshots
                                    ? indexer.lazySyncIfDirty({ onHeartbeat })
                                    : indexer.syncWorkspace({
                                        full: force,
                                        exportSnapshots,
                                        onHeartbeat,
                                    });
                        }
                        const counts = syncDb.getCounts();
                        const data = { sync: syncResult, counts };
                        return { exitCode: 0, output: JSON.stringify(data, null, 2), data };
                    }
                    catch (err) {
                        if (isBackground && String(err?.message ?? err).includes('INDEX_BUILDING')) {
                            const data = { sync: { mode: 'skipped', reason: 'index_building' } };
                            return { exitCode: 0, output: JSON.stringify(data, null, 2), data };
                        }
                        throw err;
                    }
                }
                finally {
                    syncDb.close();
                }
            });
        }
        finally {
            globalLock?.release();
        }
    }
    // Fallback to direct SQLite WAL mode access (with bounded jittered retry on SQLITE_BUSY)
    return withSqliteBusyRetry(async () => {
        const db = new AstGraphDatabase(dbPath);
        try {
            let loadedIndexer = null;
            const getIndexer = async () => {
                if (!loadedIndexer) {
                    const { AstGraphIndexer } = await import('./indexer.js');
                    loadedIndexer = new AstGraphIndexer(workspaceRoot, db);
                }
                return loadedIndexer;
            };
            // Ensure graph is initialized and lazily up to date before querying (scoped for single-file outline).
            // Uses zero-TypeScript fast check when index is clean; dynamically loads AstGraphIndexer only when dirty.
            const outlineHint = command === 'outline' && rawTargets.length === 1 ? primaryTarget : undefined;
            let indexNotice = '';
            let indexBusyBy;
            const fastCheck = checkFastIndexClean(workspaceRoot, db, outlineHint);
            if (fastCheck.status === 'busy') {
                indexBusyBy = { pid: fastCheck.lockedBy.pid, startedAt: fastCheck.lockedBy.startedAt };
                indexNotice =
                    `[index busy] pid ${fastCheck.lockedBy.pid} is re-indexing this repo; ` +
                        `results reflect the last committed index.\n`;
            }
            else if (fastCheck.status === 'needs-indexer') {
                const indexer = await getIndexer();
                const lazy = indexer.lazySyncIfDirty(outlineHint ? { targetFileHint: outlineHint } : undefined);
                if (lazy.lockedBy) {
                    indexBusyBy = lazy.lockedBy;
                    indexNotice =
                        `[index busy] pid ${lazy.lockedBy.pid} is re-indexing this repo; ` +
                            `results reflect the last committed index.\n`;
                }
            }
            const formatOutWithNotice = (cmd, payload) => {
                if (rawJson && indexBusyBy && payload && typeof payload === 'object' && !Array.isArray(payload)) {
                    return JSON.stringify({ indexBusy: indexBusyBy, ...payload }, null, 2);
                }
                const formatted = formatOut(cmd, payload);
                return !rawJson && indexNotice ? `${indexNotice}${formatted}` : formatted;
            };
            switch (command) {
                case 'status': {
                    const counts = db.getCounts();
                    const data = { mode: 'sqlite-wal', dbPath: db.dbPath, counts };
                    return { exitCode: 0, output: JSON.stringify(data, null, 2), data };
                }
                case 'symbol': {
                    const targets = rawTargets.length > 0 ? rawTargets : [''];
                    const kind = parseFlagValue(rawArgs, '--kind');
                    const limit = Number(parseFlagValue(rawArgs, '--limit') ?? '20');
                    if (targets.length > 1) {
                        const batchItems = targets.map((t) => ({
                            target: t,
                            result: kind
                                ? { query: t, kind, count: 0, matches: db.searchSymbols(t, kind, limit) }
                                : attachIntentGuardrailsToSymbol(workspaceRoot, db.getSymbolNeighborhood(t, { limit })),
                        }));
                        const data = { batchCount: batchItems.length, batchItems };
                        return { exitCode: 0, output: formatOutWithNotice('symbol', data), data };
                    }
                    const query = targets[0] ?? '';
                    if (kind) {
                        const matches = db.searchSymbols(query, kind, limit);
                        const data = { query, kind, count: matches.length, matches };
                        return { exitCode: 0, output: formatOutWithNotice('symbol', data), data };
                    }
                    const neighborhood = attachIntentGuardrailsToSymbol(workspaceRoot, db.getSymbolNeighborhood(query, { limit }));
                    return { exitCode: 0, output: formatOutWithNotice('symbol', neighborhood), data: neighborhood };
                }
                case 'refs':
                case 'references': {
                    const targets = rawTargets.length > 0 ? rawTargets : [''];
                    const limit = Number(parseFlagValue(rawArgs, '--limit') ?? '25');
                    const queryOne = (t) => {
                        const res = db.getSymbolReferences(t, { limit });
                        return res.resolvedSymbols.length === 0 &&
                            res.totalWritesCount === 0 &&
                            res.totalReadsCount === 0 &&
                            res.totalReferencesCount === 0
                            ? { ...res, didYouMean: db.suggestClosestSymbols(t, 6) }
                            : res;
                    };
                    if (targets.length > 1) {
                        const batchItems = targets.map((t) => ({
                            target: t,
                            result: queryOne(t),
                        }));
                        const data = { batchCount: batchItems.length, batchItems };
                        return { exitCode: 0, output: formatOutWithNotice('refs', data), data };
                    }
                    const data = queryOne(targets[0] ?? '');
                    return { exitCode: 0, output: formatOutWithNotice('refs', data), data };
                }
                case 'outline': {
                    const targets = rawTargets.length > 0 ? rawTargets : [''];
                    const filter = parseFlagValue(rawArgs, '--filter');
                    const kind = parseFlagValue(rawArgs, '--kind');
                    const exportedOnly = rawArgs.includes('--exported') || rawArgs.includes('--exported-only');
                    const limit = Number(parseFlagValue(rawArgs, '--limit') ?? '40');
                    if (targets.length > 1) {
                        const batchItems = targets.map((fp) => ({
                            target: fp,
                            result: db.getFileOutline(fp, { filter, kind, exportedOnly, limit }),
                        }));
                        const data = { batchCount: batchItems.length, batchItems };
                        return { exitCode: 0, output: formatOutWithNotice('outline', data), data };
                    }
                    const data = db.getFileOutline(targets[0] ?? '', {
                        filter,
                        kind,
                        exportedOnly,
                        limit,
                    });
                    return { exitCode: 0, output: formatOutWithNotice('outline', data), data };
                }
                case 'search': {
                    const targets = rawTargets.length > 0 ? rawTargets : [''];
                    const kind = parseFlagValue(rawArgs, '--kind');
                    const limit = Number(parseFlagValue(rawArgs, '--limit') ?? '15');
                    const searchOne = (query) => {
                        const matches = db.searchSymbols(query, kind, limit);
                        return matches.length === 0
                            ? {
                                workspaceRoot,
                                query,
                                kind,
                                count: 0,
                                matches,
                                didYouMean: db.suggestClosestSymbols(query, 6),
                                ...(kind ? { availableKinds: db.listKindCounts() } : {}),
                            }
                            : { workspaceRoot, query, kind, count: matches.length, matches };
                    };
                    if (targets.length > 1) {
                        const batchItems = targets.map((q) => ({
                            target: q,
                            result: searchOne(q),
                        }));
                        const data = { batchCount: batchItems.length, batchItems };
                        return { exitCode: 0, output: formatOutWithNotice('search', data), data };
                    }
                    const data = searchOne(targets[0] ?? '');
                    return { exitCode: 0, output: formatOutWithNotice('search', data), data };
                }
                case 'callers': {
                    const symbol = primaryTarget;
                    const limit = Number(parseFlagValue(rawArgs, '--limit') ?? '20');
                    const neighborhood = db.getSymbolNeighborhood(symbol, { limit });
                    const data = {
                        symbol,
                        resolvedSymbol: neighborhood.symbol,
                        count: neighborhood.callers.length,
                        totalCallersCount: neighborhood.totalCallersCount,
                        callers: neighborhood.callers,
                    };
                    return { exitCode: 0, output: formatOutWithNotice('callers', data), data };
                }
                case 'callees': {
                    const symbol = primaryTarget;
                    const limit = Number(parseFlagValue(rawArgs, '--limit') ?? '20');
                    const neighborhood = db.getSymbolNeighborhood(symbol, { limit });
                    const data = {
                        symbol,
                        resolvedSymbol: neighborhood.symbol,
                        count: neighborhood.callees.length,
                        totalCalleesCount: neighborhood.totalCalleesCount,
                        callees: neighborhood.callees,
                    };
                    return { exitCode: 0, output: formatOutWithNotice('callees', data), data };
                }
                case 'blast-radius':
                case 'blast': {
                    const symbol = primaryTarget;
                    const depth = Number(parseFlagValue(rawArgs, '--depth') ?? parseFlagValue(rawArgs, '--hops') ?? '3');
                    const data = attachIntentGuardrailsToBlast(workspaceRoot, db.getBlastRadius(symbol, depth));
                    return { exitCode: 0, output: formatOutWithNotice('blast-radius', data), data };
                }
                case 'features': {
                    if (rawArgs.includes('--sync-md')) {
                        const outFlag = parseFlagValue(rawArgs, '--out');
                        const checkOnly = rawArgs.includes('--check');
                        const syncRes = syncFeaturesMarkdown(workspaceRoot, db, {
                            outRelPath: outFlag || undefined,
                            checkOnly,
                        });
                        const output = rawJson
                            ? JSON.stringify(syncRes, null, 2)
                            : [
                                `[repo=${path.basename(workspaceRoot)}] [AST FEATURES SYNC] ${syncRes.relPath} (${syncRes.checkOnly ? (syncRes.upToDate ? 'up to date' : 'out of date') : syncRes.written ? 'updated' : 'unchanged'})`,
                                SUMMARY_MARKER,
                                `Target File: ${syncRes.outPath}`,
                                `Features Synced: ${syncRes.overlayFeatureCount} from .intent-graph/overlay.json, ${syncRes.shippedSpecCount} shipped spec(s) in docs/features/`,
                            ].join('\n');
                        return { exitCode: syncRes.checkOnly && !syncRes.upToDate ? 1 : 0, output, data: syncRes };
                    }
                    const data = buildFeaturesReport(workspaceRoot, db);
                    return { exitCode: 0, output: formatOutWithNotice('features', data), data };
                }
                case 'sync-features': {
                    const outFlag = parseFlagValue(rawArgs, '--out');
                    const checkOnly = rawArgs.includes('--check');
                    const syncRes = syncFeaturesMarkdown(workspaceRoot, db, {
                        outRelPath: outFlag || undefined,
                        checkOnly,
                    });
                    const output = rawJson
                        ? JSON.stringify(syncRes, null, 2)
                        : [
                            `[repo=${path.basename(workspaceRoot)}] [AST FEATURES SYNC] ${syncRes.relPath} (${syncRes.checkOnly ? (syncRes.upToDate ? 'up to date' : 'out of date') : syncRes.written ? 'updated' : 'unchanged'})`,
                            SUMMARY_MARKER,
                            `Target File: ${syncRes.outPath}`,
                            `Features Synced: ${syncRes.overlayFeatureCount} from .intent-graph/overlay.json, ${syncRes.shippedSpecCount} shipped spec(s) in docs/features/`,
                        ].join('\n');
                    return { exitCode: syncRes.checkOnly && !syncRes.upToDate ? 1 : 0, output, data: syncRes };
                }
                case 'drift': {
                    const staleHours = Number(parseFlagValue(rawArgs, '--stale-hours') ?? '24');
                    const data = buildDriftReport(workspaceRoot, db, {
                        staleThresholdHours: Number.isFinite(staleHours) && staleHours > 0 ? staleHours : 24,
                    });
                    return { exitCode: 0, output: formatOutWithNotice('drift', data), data };
                }
                case 'capture': {
                    const brainDir = parseFlagValue(rawArgs, '--brain-dir');
                    const limit = Number(parseFlagValue(rawArgs, '--limit') ?? '20');
                    const writesOnly = rawArgs.includes('--writes-only');
                    const data = captureAntigravitySessions(workspaceRoot, db, {
                        brainDir,
                        limit: Number.isFinite(limit) && limit > 0 ? limit : 20,
                        writesOnly,
                    });
                    return { exitCode: 0, output: formatOutWithNotice('capture', data), data };
                }
                case 'ui':
                case 'graph-ui': {
                    const payload = buildIntentGraphPayload(workspaceRoot, db);
                    const outFlag = parseFlagValue(rawArgs, '--out');
                    const outPath = outFlag
                        ? path.resolve(workspaceRoot, outFlag)
                        : path.join(workspaceRoot, '.ast-graph', 'intent-overlay.html');
                    fs.mkdirSync(path.dirname(outPath), { recursive: true });
                    const html = renderIntentGraphHtml(payload);
                    fs.writeFileSync(outPath, html, 'utf8');
                    if (rawArgs.includes('--open')) {
                        const openCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
                        const openArgs = process.platform === 'win32' ? ['/c', 'start', '', outPath] : [outPath];
                        execFile(openCmd, openArgs, () => {
                            // fire-and-forget browser launch
                        });
                    }
                    const resultData = {
                        workspaceRoot,
                        outPath,
                        overlayPath: payload.overlayPath,
                        stats: payload.stats,
                    };
                    const output = rawJson
                        ? JSON.stringify(resultData, null, 2)
                        : [
                            `[repo=${path.basename(workspaceRoot)}] [AST UI] Generated live intent overlay graph -> ${outPath}`,
                            SUMMARY_MARKER,
                            `Output HTML: ${outPath}`,
                            `Graph Stats: ${payload.stats.sessions} sessions, ${payload.stats.features} features, ${payload.stats.activeRules} active rules (${payload.stats.supersededRules} superseded), ${payload.stats.codeNodes} code nodes`,
                        ].join('\n');
                    return { exitCode: 0, output, data: resultData };
                }
                case 'tests-for':
                case 'tests': {
                    const symbol = primaryTarget;
                    const data = db.getTestsForChange(symbol);
                    return { exitCode: 0, output: formatOutWithNotice('tests-for', data), data };
                }
                case 'lineage': {
                    const target = primaryTarget;
                    const data = db.getCrossLayerLineage(target);
                    return { exitCode: 0, output: formatOutWithNotice('lineage', data), data };
                }
                case 'path': {
                    const from = positionals[1] ?? '';
                    const to = positionals[2] ?? '';
                    const depth = Number(parseFlagValue(rawArgs, '--depth') ?? parseFlagValue(rawArgs, '--hops') ?? '6');
                    const data = db.findShortestPath(from, to, depth);
                    return { exitCode: 0, output: formatOutWithNotice('path', data), data };
                }
                case 'analyze': {
                    const { analyzeGraph } = await import('./analyzer.js');
                    const data = analyzeGraph(db);
                    return { exitCode: 0, output: JSON.stringify(data, null, 2), data };
                }
                case 'benchmark': {
                    const indexer = await getIndexer();
                    const { runBenchmark } = await import('./analyzer.js');
                    const data = runBenchmark(workspaceRoot, db, indexer);
                    return { exitCode: 0, output: JSON.stringify(data, null, 2), data };
                }
                case 'export': {
                    const format = (parseFlagValue(rawArgs, '--format') ?? positionals[1] ?? 'both').toLowerCase();
                    const exportDir = path.dirname(db.dbPath);
                    const exported = db.exportGraph(exportDir);
                    if (format === 'cypher' || format === 'opencypher') {
                        const cypherText = fs.readFileSync(exported.cypherPath, 'utf8');
                        return { exitCode: 0, output: cypherText, data: exported };
                    }
                    if (format === 'jsonl') {
                        const jsonlText = fs.readFileSync(exported.jsonlPath, 'utf8');
                        return { exitCode: 0, output: jsonlText, data: exported };
                    }
                    return { exitCode: 0, output: JSON.stringify(exported, null, 2), data: exported };
                }
                default: {
                    const helpData = {
                        error: `Unknown command: ${command}`,
                        commands: [
                            'sync [--force]',
                            'status',
                            'symbol <query...> [--kind <kind>] [--limit <n>] [--raw-json]',
                            'refs <propertyOrSymbol...> [--limit <n>] [--raw-json]',
                            'outline <filePath...> [--filter <substr>] [--kind <kind>] [--exported] [--limit <n>] [--raw-json]',
                            'search <query...> [--kind <kind>] [--limit <n>] [--raw-json]',
                            'callers <symbol> [--limit <n>] [--raw-json]',
                            'callees <symbol> [--limit <n>] [--raw-json]',
                            'blast | blast-radius <symbol> [--depth <n>] [--raw-json]',
                            'features [--sync-md] [--out <file>] [--check] [--raw-json]',
                            'sync-features [--out <file>] [--check] [--raw-json]',
                            'drift [--stale-hours <n>] [--raw-json]',
                            'capture [--brain-dir <dir>] [--limit <n>] [--writes-only] [--raw-json]',
                            'ui | graph-ui [--out <file>] [--open] [--raw-json]',
                            'tests | tests-for <symbol> [--raw-json]',
                            'lineage <schemaOrRoute> [--raw-json]',
                            'path <fromSymbol> <toSymbol> [--depth <n>] [--raw-json]',
                            'analyze',
                            'benchmark',
                            'export [--format jsonl|cypher|both]',
                        ],
                    };
                    return { exitCode: 1, output: JSON.stringify(helpData, null, 2), data: helpData };
                }
            }
        }
        finally {
            db.close();
        }
    });
}
const isMain = (() => {
    if (!process.argv[1])
        return false;
    if (process.argv[1].endsWith('/cli.js') || process.argv[1].endsWith('/cli.ts'))
        return true;
    try {
        return (fs.realpathSync(path.resolve(process.argv[1])) ===
            fs.realpathSync(fileURLToPath(import.meta.url)));
    }
    catch {
        return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
    }
})();
if (isMain) {
    process.stdout.on('error', (err) => {
        if (err.code === 'EPIPE') {
            process.exit(0);
        }
    });
    executeCliCommand(process.argv.slice(2))
        .then(({ exitCode, output }) => {
        process.stdout.write(`${output}\n`);
        process.exitCode = exitCode;
    })
        .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`${JSON.stringify({ error: message })}\n`);
        process.exitCode = 1;
    });
}
//# sourceMappingURL=cli.js.map