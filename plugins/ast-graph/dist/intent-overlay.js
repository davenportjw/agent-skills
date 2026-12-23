import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export const INTENT_OVERLAY_DIR = '.intent-graph';
export const INTENT_OVERLAY_FILENAME = 'overlay.json';
export const INTENT_OVERLAY_REL_PATH = `${INTENT_OVERLAY_DIR}/${INTENT_OVERLAY_FILENAME}`;
export const FEATURES_MD_REL_PATH = 'docs/FEATURES.md';
export const FEATURES_SPECS_DIR_REL_PATH = 'docs/features';
export const SHIPPED_FEATURES_START = '<!-- ast-graph:shipped-features:start -->';
export const SHIPPED_FEATURES_END = '<!-- ast-graph:shipped-features:end -->';
export const PLANNED_FEATURES_START = '<!-- speculative-dev:planned-features:start -->';
export const PLANNED_FEATURES_END = '<!-- speculative-dev:planned-features:end -->';
function toPosixPath(p) {
    return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}
function parseTimestampMs(raw) {
    if (!raw)
        return 0;
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        const ms = Date.parse(`${trimmed}T23:59:59.999Z`);
        return Number.isFinite(ms) ? ms : 0;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : 0;
}
export function getIntentOverlayPath(workspaceRoot) {
    return path.join(workspaceRoot, INTENT_OVERLAY_DIR, INTENT_OVERLAY_FILENAME);
}
/**
 * Load `<repo>/.intent-graph/overlay.json` if present.
 * Returns null if the file does not exist.
 * When `strict` is false (default for blast/symbol enrichment), invalid JSON is ignored safely.
 */
export function loadIntentOverlay(workspaceRoot, options) {
    const overlayPath = getIntentOverlayPath(workspaceRoot);
    if (!fs.existsSync(overlayPath)) {
        return null;
    }
    try {
        const raw = fs.readFileSync(overlayPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.features)) {
            if (options?.strict) {
                throw new Error(`Invalid intent overlay at ${overlayPath}: expected "features" array.`);
            }
            return null;
        }
        const features = parsed.features
            .filter((f) => Boolean(f && typeof f.id === 'string' && typeof f.name === 'string'))
            .map((f) => ({
            id: f.id,
            name: f.name,
            summary: typeof f.summary === 'string' ? f.summary : '',
            updatedAt: typeof f.updatedAt === 'string' ? f.updatedAt : '',
            rules: Array.isArray(f.rules)
                ? f.rules
                    .filter((r) => Boolean(r && typeof r.id === 'string' && typeof r.title === 'string'))
                    .map((r) => ({
                    id: r.id,
                    title: r.title,
                    how: typeof r.how === 'string' ? r.how : undefined,
                    detail: typeof r.detail === 'string' ? r.detail : '',
                    status: r.status === 'superseded' ? 'superseded' : 'active',
                    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : f.updatedAt || '',
                    supersedes: typeof r.supersedes === 'string' ? r.supersedes : undefined,
                    supersededBy: typeof r.supersededBy === 'string' ? r.supersededBy : undefined,
                    symbols: Array.isArray(r.symbols) ? r.symbols.map(String) : [],
                    files: Array.isArray(r.files) ? r.files.map(toPosixPath) : [],
                    tests: Array.isArray(r.tests) ? r.tests.map(String) : [],
                    sessions: Array.isArray(r.sessions) ? r.sessions.map(String) : [],
                }))
                : [],
        }));
        return {
            schemaVersion: '1.0',
            product: typeof parsed.product === 'string' ? parsed.product : undefined,
            features,
            sessions: Array.isArray(parsed.sessions) ? parsed.sessions : undefined,
        };
    }
    catch (err) {
        if (options?.strict) {
            throw err;
        }
        return null;
    }
}
function matchAnchor(anchor, candidates) {
    const norm = anchor.trim();
    if (!norm)
        return null;
    // Support "filePath#SymbolName" anchors for disambiguation
    const hashIdx = norm.indexOf('#');
    if (hashIdx > 0) {
        const reqFile = toPosixPath(norm.slice(0, hashIdx));
        const reqSym = norm.slice(hashIdx + 1).trim();
        for (const c of candidates) {
            const cFile = c.filePath ? toPosixPath(c.filePath) : '';
            if (cFile === reqFile &&
                (c.name === reqSym || c.qualifiedName === reqSym || (c.qualifiedName && c.qualifiedName.endsWith(`.${reqSym}`)))) {
                return norm;
            }
        }
        return null;
    }
    for (const c of candidates) {
        if (c.name === norm || c.qualifiedName === norm) {
            return norm;
        }
        if (c.qualifiedName && c.qualifiedName.endsWith(`.${norm}`)) {
            return norm;
        }
    }
    return null;
}
function matchFileAnchor(fileAnchor, candidateFiles) {
    const norm = toPosixPath(fileAnchor);
    if (!norm)
        return null;
    if (candidateFiles.has(norm))
        return norm;
    if (norm.endsWith('/*')) {
        const prefix = norm.slice(0, -1);
        for (const f of candidateFiles) {
            if (f.startsWith(prefix))
                return norm;
        }
    }
    return null;
}
export function matchIntentGuardrails(workspaceRoot, candidates, extraFiles = []) {
    const overlay = loadIntentOverlay(workspaceRoot, { strict: false });
    if (!overlay || overlay.features.length === 0)
        return null;
    const candidateFiles = new Set();
    for (const c of candidates) {
        if (c.filePath)
            candidateFiles.add(toPosixPath(c.filePath));
    }
    for (const f of extraFiles) {
        if (f)
            candidateFiles.add(toPosixPath(f));
    }
    if (candidates.length === 0 && candidateFiles.size === 0)
        return null;
    const featureMap = new Map();
    const activeRules = [];
    const supersededRules = [];
    const seenRuleIds = new Set();
    for (const feature of overlay.features) {
        for (const rule of feature.rules) {
            if (seenRuleIds.has(rule.id))
                continue;
            let matchedBy = null;
            for (const symAnchor of rule.symbols ?? []) {
                const m = matchAnchor(symAnchor, candidates);
                if (m) {
                    matchedBy = m;
                    break;
                }
            }
            if (!matchedBy) {
                for (const fileAnchor of rule.files ?? []) {
                    const m = matchFileAnchor(fileAnchor, candidateFiles);
                    if (m) {
                        matchedBy = m;
                        break;
                    }
                }
            }
            if (!matchedBy)
                continue;
            seenRuleIds.add(rule.id);
            featureMap.set(feature.id, {
                id: feature.id,
                name: feature.name,
                updatedAt: feature.updatedAt,
            });
            const entry = {
                featureId: feature.id,
                featureName: feature.name,
                featureUpdatedAt: feature.updatedAt,
                ruleId: rule.id,
                title: rule.title,
                how: rule.how,
                detail: rule.detail,
                status: rule.status,
                updatedAt: rule.updatedAt || feature.updatedAt,
                supersedes: rule.supersedes,
                supersededBy: rule.supersededBy,
                matchedBy,
                tests: rule.tests ?? [],
                sessions: rule.sessions ?? [],
            };
            if (rule.status === 'superseded') {
                supersededRules.push(entry);
            }
            else {
                activeRules.push(entry);
            }
        }
    }
    if (activeRules.length === 0 && supersededRules.length === 0)
        return null;
    activeRules.sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));
    supersededRules.sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));
    return {
        overlayPath: INTENT_OVERLAY_REL_PATH,
        features: [...featureMap.values()].sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt)),
        activeRules,
        supersededRules,
    };
}
export function attachIntentGuardrailsToBlast(workspaceRoot, result) {
    const candidates = [
        ...result.resolvedSymbols.map((s) => ({
            name: s.name,
            qualifiedName: s.qualifiedName,
            filePath: s.filePath,
        })),
        ...result.impactedNodes.map((n) => ({
            name: n.name,
            qualifiedName: n.qualifiedName,
            filePath: n.filePath,
        })),
    ];
    const extraFiles = result.impactedFiles.map((f) => f.filePath);
    const guardrails = matchIntentGuardrails(workspaceRoot, candidates, extraFiles);
    return guardrails ? { ...result, intentGuardrails: guardrails } : result;
}
export function attachIntentGuardrailsToSymbol(workspaceRoot, result) {
    if (!result.symbol)
        return result;
    const candidates = [
        {
            name: result.symbol.name,
            qualifiedName: result.symbol.qualifiedName,
            filePath: result.symbol.filePath,
        },
    ];
    const guardrails = matchIntentGuardrails(workspaceRoot, candidates, [result.symbol.filePath]);
    return guardrails ? { ...result, intentGuardrails: guardrails } : result;
}
function hasTraversalSegment(normPath) {
    return normPath.split('/').some((seg) => seg === '..');
}
function isPathInsideWorkspace(workspaceRoot, candidateAbs) {
    const resolvedRoot = path.resolve(workspaceRoot);
    let realRoot = resolvedRoot;
    try {
        realRoot = fs.realpathSync(resolvedRoot);
    }
    catch {
        // keep resolved root
    }
    const abs = path.resolve(candidateAbs);
    const insideLexical = abs === resolvedRoot ||
        abs.startsWith(resolvedRoot + path.sep) ||
        abs === realRoot ||
        abs.startsWith(realRoot + path.sep);
    if (!insideLexical) {
        return false;
    }
    // Resolve symlinks on the target (or its nearest existing ancestor) so symlink escapes are always blocked
    let probe = abs;
    while (!fs.existsSync(probe)) {
        const parent = path.dirname(probe);
        if (parent === probe)
            break;
        probe = parent;
    }
    if (fs.existsSync(probe)) {
        try {
            const realProbe = fs.realpathSync(probe);
            return realProbe === realRoot || realProbe.startsWith(realRoot + path.sep);
        }
        catch {
            return false;
        }
    }
    return true;
}
function isLooksLikeTestFilePath(relPath) {
    const norm = toPosixPath(relPath).toLowerCase();
    return (norm.startsWith('test/') ||
        norm.startsWith('tests/') ||
        norm.includes('/test/') ||
        norm.includes('/tests/') ||
        norm.includes('/__tests__/') ||
        /\.(test|spec)\.[a-z0-9]+$/.test(norm) ||
        /_test\.[a-z0-9]+$/.test(norm) ||
        /(^|\/)test_[^/]+\.[a-z0-9]+$/.test(norm));
}
function isVerifiedTestAnchor(workspaceRoot, db, trackedFiles, testAnchor) {
    const norm = toPosixPath(testAnchor);
    if (hasTraversalSegment(norm))
        return false;
    const fileCheck = fileExistsOrGlobMatches(workspaceRoot, trackedFiles, norm);
    if (fileCheck.exists) {
        // Verify it is actually a test file (either named/located like a test or has TestCase/TestSuite symbols in ast.db)
        if (isLooksLikeTestFilePath(norm))
            return true;
        const outline = db.getFileOutline(norm, { limit: 10 });
        if (outline.symbols.some((s) => s.kind === 'TestCase' || s.kind === 'TestSuite')) {
            return true;
        }
        return false;
    }
    // Allow exact TestCase or TestSuite symbol name
    const matches = db
        .resolveTargetSymbols(testAnchor.trim())
        .filter((s) => (s.kind === 'TestCase' || s.kind === 'TestSuite') && isExactSymbolMatch(s, testAnchor.trim()));
    return matches.length > 0;
}
function isExactSymbolMatch(sym, query) {
    return (sym.name === query ||
        sym.qualifiedName === query ||
        sym.qualifiedName.endsWith(`.${query}`) ||
        sym.qualifiedName.endsWith(`#${query}`));
}
function resolveAnchorInDb(workspaceRoot, db, anchor) {
    const norm = anchor.trim();
    const hashIdx = norm.indexOf('#');
    if (hashIdx > 0) {
        const reqFile = toPosixPath(norm.slice(0, hashIdx));
        const reqSym = norm.slice(hashIdx + 1).trim();
        const matches = db
            .resolveTargetSymbols(reqSym)
            .filter((s) => toPosixPath(s.filePath) === reqFile && isExactSymbolMatch(s, reqSym));
        return {
            resolved: matches.length > 0,
            filePaths: [...new Set(matches.map((m) => toPosixPath(m.filePath)))],
            symbolIds: matches.map((m) => m.id),
            symbolNames: matches.map((m) => m.name),
        };
    }
    const matches = db.resolveTargetSymbols(norm).filter((s) => isExactSymbolMatch(s, norm));
    if (matches.length > 0) {
        return {
            resolved: true,
            filePaths: [...new Set(matches.map((m) => toPosixPath(m.filePath)))],
            symbolIds: matches.map((m) => m.id),
            symbolNames: matches.map((m) => m.name),
        };
    }
    // Fallback: check if anchor was actually a file path strictly inside workspaceRoot
    if (!hasTraversalSegment(toPosixPath(norm))) {
        const maybeFile = path.resolve(workspaceRoot, norm);
        if (isPathInsideWorkspace(workspaceRoot, maybeFile) && fs.existsSync(maybeFile) && fs.statSync(maybeFile).isFile()) {
            return { resolved: true, filePaths: [toPosixPath(norm)], symbolIds: [], symbolNames: [] };
        }
    }
    return { resolved: false, filePaths: [], symbolIds: [], symbolNames: [] };
}
function fileExistsOrGlobMatches(workspaceRoot, trackedFiles, fileAnchor) {
    const norm = toPosixPath(fileAnchor);
    if (hasTraversalSegment(norm)) {
        return { exists: false, matchedPaths: [] };
    }
    if (norm.endsWith('/*')) {
        const prefix = norm.slice(0, -1);
        const matched = [...trackedFiles.keys()].filter((p) => toPosixPath(p).startsWith(prefix));
        if (matched.length > 0)
            return { exists: true, matchedPaths: matched };
        const dirAbs = path.resolve(workspaceRoot, prefix);
        if (isPathInsideWorkspace(workspaceRoot, dirAbs) && fs.existsSync(dirAbs) && fs.statSync(dirAbs).isDirectory()) {
            const entries = fs
                .readdirSync(dirAbs)
                .filter((e) => isPathInsideWorkspace(workspaceRoot, path.join(dirAbs, e)));
            return { exists: entries.length > 0, matchedPaths: entries.slice(0, 10).map((e) => `${prefix}${e}`) };
        }
        return { exists: false, matchedPaths: [] };
    }
    if (trackedFiles.has(norm))
        return { exists: true, matchedPaths: [norm] };
    const abs = path.resolve(workspaceRoot, norm);
    if (isPathInsideWorkspace(workspaceRoot, abs) && fs.existsSync(abs)) {
        return { exists: true, matchedPaths: [norm] };
    }
    return { exists: false, matchedPaths: [] };
}
export function buildFeaturesReport(workspaceRoot, db) {
    const overlayPath = INTENT_OVERLAY_REL_PATH;
    const overlay = loadIntentOverlay(workspaceRoot, { strict: true });
    if (!overlay) {
        return {
            workspaceRoot,
            overlayPath,
            hasOverlay: false,
            featureCount: 0,
            activeRuleCount: 0,
            supersededRuleCount: 0,
            features: [],
        };
    }
    let totalActive = 0;
    let totalSuperseded = 0;
    const trackedFiles = db.getTrackedFilesMap();
    const featureItems = [];
    for (const feature of overlay.features) {
        let activeCount = 0;
        let supersededCount = 0;
        let declaredSymCount = 0;
        let resolvedSymCount = 0;
        const testsSet = new Set();
        const rulesOut = feature.rules.map((rule) => {
            if (rule.status === 'superseded') {
                supersededCount += 1;
                totalSuperseded += 1;
            }
            else {
                activeCount += 1;
                totalActive += 1;
            }
            for (const t of rule.tests ?? []) {
                if (isVerifiedTestAnchor(workspaceRoot, db, trackedFiles, t)) {
                    testsSet.add(t);
                }
            }
            for (const sym of rule.symbols ?? []) {
                declaredSymCount += 1;
                const res = resolveAnchorInDb(workspaceRoot, db, sym);
                if (res.resolved) {
                    resolvedSymCount += 1;
                    for (const name of res.symbolNames.slice(0, 2)) {
                        const hood = db.getSymbolNeighborhood(name, { limit: 5 });
                        for (const ct of hood.coveringTests) {
                            testsSet.add(toPosixPath(ct.filePath));
                        }
                    }
                }
            }
            return {
                id: rule.id,
                title: rule.title,
                status: rule.status,
                updatedAt: rule.updatedAt,
                supersedes: rule.supersedes,
                symbols: rule.symbols ?? [],
                files: rule.files ?? [],
                tests: rule.tests ?? [],
            };
        });
        featureItems.push({
            id: feature.id,
            name: feature.name,
            summary: feature.summary,
            updatedAt: feature.updatedAt,
            activeRuleCount: activeCount,
            supersededRuleCount: supersededCount,
            resolvedSymbolCount: resolvedSymCount,
            declaredSymbolCount: declaredSymCount,
            coveringTests: [...testsSet].sort(),
            rules: rulesOut,
        });
    }
    featureItems.sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));
    return {
        workspaceRoot,
        overlayPath,
        hasOverlay: true,
        product: overlay.product,
        featureCount: featureItems.length,
        activeRuleCount: totalActive,
        supersededRuleCount: totalSuperseded,
        features: featureItems,
    };
}
export function buildDriftReport(workspaceRoot, db, options) {
    const overlayPath = INTENT_OVERLAY_REL_PATH;
    const overlay = loadIntentOverlay(workspaceRoot, { strict: true });
    if (!overlay) {
        return {
            workspaceRoot,
            overlayPath,
            hasOverlay: false,
            checkedRuleCount: 0,
            orphanedAnchors: [],
            unprotectedRules: [],
            staleRules: [],
            clean: true,
        };
    }
    const staleThresholdMs = (options?.staleThresholdHours ?? 24) * 3600 * 1000;
    const trackedFiles = db.getTrackedFilesMap();
    const orphanedAnchors = [];
    const unprotectedRules = [];
    const staleRules = [];
    let checkedRuleCount = 0;
    for (const feature of overlay.features) {
        for (const rule of feature.rules) {
            if (rule.status === 'superseded')
                continue;
            checkedRuleCount += 1;
            const linkedFiles = new Set();
            let hasCoveringTest = false;
            for (const testAnchor of rule.tests ?? []) {
                if (isVerifiedTestAnchor(workspaceRoot, db, trackedFiles, testAnchor)) {
                    hasCoveringTest = true;
                }
                else {
                    orphanedAnchors.push({
                        featureId: feature.id,
                        featureName: feature.name,
                        ruleId: rule.id,
                        ruleTitle: rule.title,
                        anchorKind: 'test',
                        anchor: testAnchor,
                    });
                }
            }
            for (const sym of rule.symbols ?? []) {
                const res = resolveAnchorInDb(workspaceRoot, db, sym);
                if (!res.resolved) {
                    orphanedAnchors.push({
                        featureId: feature.id,
                        featureName: feature.name,
                        ruleId: rule.id,
                        ruleTitle: rule.title,
                        anchorKind: 'symbol',
                        anchor: sym,
                    });
                }
                else {
                    for (const fp of res.filePaths)
                        linkedFiles.add(fp);
                    if (!hasCoveringTest) {
                        for (const name of res.symbolNames.slice(0, 3)) {
                            const hood = db.getSymbolNeighborhood(name, { limit: 3 });
                            if (hood.coveringTests.length > 0) {
                                hasCoveringTest = true;
                                break;
                            }
                        }
                    }
                }
            }
            for (const fAnchor of rule.files ?? []) {
                const check = fileExistsOrGlobMatches(workspaceRoot, trackedFiles, fAnchor);
                if (!check.exists) {
                    orphanedAnchors.push({
                        featureId: feature.id,
                        featureName: feature.name,
                        ruleId: rule.id,
                        ruleTitle: rule.title,
                        anchorKind: 'file',
                        anchor: fAnchor,
                    });
                }
                else {
                    for (const mp of check.matchedPaths)
                        linkedFiles.add(toPosixPath(mp));
                }
            }
            if (!hasCoveringTest) {
                unprotectedRules.push({
                    featureId: feature.id,
                    featureName: feature.name,
                    ruleId: rule.id,
                    ruleTitle: rule.title,
                    updatedAt: rule.updatedAt,
                });
            }
            const ruleMs = parseTimestampMs(rule.updatedAt || feature.updatedAt);
            if (ruleMs > 0) {
                for (const fp of linkedFiles) {
                    const tracked = trackedFiles.get(fp);
                    let mtimeMs = tracked?.mtimeMs ?? 0;
                    if (!mtimeMs) {
                        const abs = path.join(workspaceRoot, fp);
                        if (fs.existsSync(abs)) {
                            mtimeMs = fs.statSync(abs).mtimeMs;
                        }
                    }
                    if (mtimeMs > ruleMs + staleThresholdMs) {
                        staleRules.push({
                            featureId: feature.id,
                            featureName: feature.name,
                            ruleId: rule.id,
                            ruleTitle: rule.title,
                            ruleUpdatedAt: rule.updatedAt || feature.updatedAt,
                            filePath: fp,
                            fileModifiedAt: new Date(mtimeMs).toISOString().slice(0, 16) + 'Z',
                            lagHours: Math.round((mtimeMs - ruleMs) / 3600000),
                        });
                    }
                }
            }
        }
    }
    return {
        workspaceRoot,
        overlayPath,
        hasOverlay: true,
        checkedRuleCount,
        orphanedAnchors,
        unprotectedRules,
        staleRules,
        clean: orphanedAnchors.length === 0 && unprotectedRules.length === 0 && staleRules.length === 0,
    };
}
function cleanUserPrompt(raw) {
    const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
    const inner = (m ? m[1] : raw).replace(/\s+/g, ' ').trim();
    return inner.length > 220 ? `${inner.slice(0, 219)}…` : inner;
}
/**
 * Passively scan Antigravity transcripts for sessions that genuinely belong to `workspaceRoot`.
 * Requires strict workspace/file-write provenance (never substring matching) so global hooks
 * injected into unrelated sessions are excluded automatically.
 */
export function captureAntigravitySessions(workspaceRoot, db, options) {
    const resolvedRoot = path.resolve(workspaceRoot);
    let realRoot = resolvedRoot;
    try {
        realRoot = fs.realpathSync(resolvedRoot);
    }
    catch {
        realRoot = resolvedRoot;
    }
    const rootVariants = [...new Set([resolvedRoot, realRoot])];
    const rootPrefixes = rootVariants.map((r) => (r.endsWith(path.sep) ? r : `${r}${path.sep}`));
    const brainDir = options?.brainDir
        ? path.resolve(options.brainDir)
        : path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    const limit = options?.limit ?? 20;
    if (!fs.existsSync(brainDir)) {
        return {
            workspaceRoot: resolvedRoot,
            brainDir,
            scannedCount: 0,
            filteredNoiseCount: 0,
            sessions: [],
        };
    }
    const overlay = loadIntentOverlay(resolvedRoot, { strict: false });
    const fileToFeatures = new Map();
    if (overlay) {
        for (const f of overlay.features) {
            for (const r of f.rules) {
                for (const fp of r.files ?? []) {
                    const norm = toPosixPath(fp);
                    const set = fileToFeatures.get(norm) ?? new Set();
                    set.add(f.name);
                    fileToFeatures.set(norm, set);
                }
                for (const sym of r.symbols ?? []) {
                    const resolved = resolveAnchorInDb(resolvedRoot, db, sym);
                    for (const fp of resolved.filePaths) {
                        const set = fileToFeatures.get(fp) ?? new Set();
                        set.add(f.name);
                        fileToFeatures.set(fp, set);
                    }
                }
            }
        }
    }
    let scannedCount = 0;
    let filteredNoiseCount = 0;
    const candidates = [];
    for (const entry of fs.readdirSync(brainDir)) {
        const tpath = path.join(brainDir, entry, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tpath))
            continue;
        scannedCount += 1;
        let raw;
        try {
            raw = fs.readFileSync(tpath, 'utf8');
        }
        catch {
            continue;
        }
        // Fast pre-check before JSON parsing (match either logical or realpath root, plus basename fallback for symlinks)
        const rootBasename = path.basename(realRoot);
        if (!rootVariants.some((rv) => raw.includes(rv)) && !(rootBasename && raw.includes(rootBasename))) {
            continue;
        }
        const matchTargetInRepo = (targetPath) => {
            if (!targetPath)
                return null;
            for (const prefix of rootPrefixes) {
                if (targetPath.startsWith(prefix)) {
                    return toPosixPath(targetPath.slice(prefix.length));
                }
            }
            if (fs.existsSync(targetPath)) {
                try {
                    const realTarget = fs.realpathSync(targetPath);
                    for (const prefix of rootPrefixes) {
                        if (realTarget.startsWith(prefix)) {
                            return toPosixPath(realTarget.slice(prefix.length));
                        }
                    }
                }
                catch {
                    // ignore
                }
            }
            return null;
        };
        let firstTs = '';
        let lastTs = '';
        let firstPrompt = '';
        let promptCount = 0;
        let boundToWorkspace = false;
        const filesTouched = new Set();
        for (const line of raw.split('\n')) {
            if (!line.trim())
                continue;
            let obj;
            try {
                obj = JSON.parse(line);
            }
            catch {
                continue;
            }
            const ts = typeof obj.created_at === 'string' ? obj.created_at : '';
            if (ts) {
                if (!firstTs)
                    firstTs = ts;
                lastTs = ts;
            }
            const type = String(obj.type ?? '');
            if (type === 'USER_INPUT') {
                promptCount += 1;
                if (!firstPrompt) {
                    const content = Array.isArray(obj.content) ? obj.content.join(' ') : String(obj.content ?? '');
                    firstPrompt = cleanUserPrompt(content);
                }
            }
            else if (type === 'SYSTEM_MESSAGE') {
                const content = String(obj.content ?? '');
                if (rootVariants.some((rv) => content.includes(`--workspace ${rv}`) || content.includes(`Roots: --workspace ${rv}`))) {
                    boundToWorkspace = true;
                }
            }
            else if (type === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls)) {
                for (const tc of obj.tool_calls) {
                    const name = String(tc.name ?? tc.tool_name ?? '');
                    if (name !== 'write_file' &&
                        name !== 'edit_file' &&
                        name !== 'replace_file_content' &&
                        name !== 'multi_replace_file_content') {
                        continue;
                    }
                    let args = {};
                    const rawArgs = tc.arguments ?? tc.args;
                    if (typeof rawArgs === 'string') {
                        try {
                            args = JSON.parse(rawArgs);
                        }
                        catch {
                            args = {};
                        }
                    }
                    else if (rawArgs && typeof rawArgs === 'object') {
                        args = rawArgs;
                    }
                    const rawTarget = String(args.Path ?? args.TargetFile ?? args.path ?? '').trim();
                    const target = rawTarget.startsWith('"') && rawTarget.endsWith('"') && rawTarget.length >= 2
                        ? rawTarget.slice(1, -1)
                        : rawTarget;
                    const rel = matchTargetInRepo(target);
                    if (rel && !rel.startsWith('.ast-graph/')) {
                        filesTouched.add(rel);
                    }
                }
            }
        }
        // Strict provenance filter: require >= 1 real user prompt AND either file writes or exact workspace binding
        if (promptCount === 0 || (filesTouched.size === 0 && !boundToWorkspace)) {
            filteredNoiseCount += 1;
            continue;
        }
        if (options?.writesOnly && filesTouched.size === 0) {
            filteredNoiseCount += 1;
            continue;
        }
        const sortedFiles = [...filesTouched].sort();
        const matchedFeaturesSet = new Set();
        const topSymbols = [];
        for (const fp of sortedFiles) {
            const mf = fileToFeatures.get(fp);
            if (mf) {
                for (const fname of mf)
                    matchedFeaturesSet.add(fname);
            }
            if (topSymbols.length < 8) {
                const outline = db.getFileOutline(fp, { exportedOnly: true, limit: 3 });
                for (const s of outline.symbols) {
                    if (topSymbols.length < 8 && s.name && !topSymbols.includes(`${fp}#${s.name}`)) {
                        topSymbols.push(`${fp}#${s.name}`);
                    }
                }
            }
        }
        candidates.push({
            sessionId: entry,
            firstTs,
            lastTs,
            date: (lastTs || firstTs).slice(0, 10) || 'unknown',
            promptCount,
            firstPrompt,
            provenance: filesTouched.size > 0 ? 'file_write' : 'workspace_root',
            filesTouched: sortedFiles,
            matchedFeatures: [...matchedFeaturesSet].sort(),
            topSymbols,
        });
    }
    candidates.sort((a, b) => parseTimestampMs(b.lastTs || b.firstTs) - parseTimestampMs(a.lastTs || a.firstTs));
    return {
        workspaceRoot: resolvedRoot,
        brainDir,
        scannedCount,
        filteredNoiseCount,
        sessions: candidates.slice(0, limit),
    };
}
export function formatIntentGuardrailsLines(guardrails) {
    if (!guardrails)
        return [];
    const lines = [];
    const featSummary = guardrails.features
        .slice(0, 4)
        .map((f) => `${f.name} (${f.updatedAt || 'undated'})`)
        .join(', ');
    lines.push(`User Features (${guardrails.features.length}): ${featSummary}`);
    for (const r of guardrails.activeRules.slice(0, 4)) {
        const testsHint = r.tests.length > 0 ? ` [tests: ${r.tests.slice(0, 2).join(', ')}]` : '';
        const summary = r.how ? `${r.how} — ${r.detail}` : r.detail;
        lines.push(`  Rule [${r.updatedAt}] ${r.title}: ${summary}${testsHint}`);
    }
    if (guardrails.activeRules.length > 4) {
        lines.push(`  ... +${guardrails.activeRules.length - 4} more active rules in ${guardrails.overlayPath}`);
    }
    for (const s of guardrails.supersededRules.slice(0, 2)) {
        const replacedBy = s.supersededBy ? ` (replaced by ${s.supersededBy})` : '';
        lines.push(`  Rejected/Superseded [${s.updatedAt}] ${s.title}${replacedBy}: ${s.detail}`);
    }
    return lines;
}
function formatShortDateLabel(raw, fallbackMs) {
    const ms = parseTimestampMs(raw) || fallbackMs || 0;
    if (!ms)
        return raw || 'undated';
    const d = new Date(ms);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
/**
 * Build a live, zero-mock Intent -> User Feature -> Rule -> Code graph payload directly
 * from `<repo>/.intent-graph/overlay.json` and `<repo>/.ast-graph/ast.db`.
 */
export function buildIntentGraphPayload(workspaceRoot, db) {
    const overlay = loadIntentOverlay(workspaceRoot, { strict: true });
    if (!overlay) {
        throw new Error(`No intent overlay found at ${INTENT_OVERLAY_REL_PATH}. Run \`capture\` to inspect sessions and create ${INTENT_OVERLAY_REL_PATH} first.`);
    }
    const trackedFiles = db.getTrackedFilesMap();
    const counts = db.getCounts();
    const nodes = [];
    const edges = [];
    const edgeKeys = new Set();
    const addEdge = (e) => {
        const k = `${e.s}->${e.t}:${e.type}`;
        if (e.s === e.t || edgeKeys.has(k))
            return;
        edgeKeys.add(k);
        edges.push(e);
    };
    let activeRules = 0;
    let supersededRules = 0;
    // Map code module key (primary file path) -> aggregated code node metadata
    const codeNodeMap = new Map();
    // 1. Features (Col 1) & Rules (Col 2) + Resolve Code Nodes (Col 3)
    const featureById = new Map();
    const ruleById = new Map();
    for (const f of overlay.features) {
        featureById.set(f.id, f);
        const fMs = parseTimestampMs(f.updatedAt);
        nodes.push({
            id: f.id,
            col: 1,
            kind: 'feature',
            badge: 'FEATURE',
            date: formatShortDateLabel(f.updatedAt, fMs),
            timestampMs: fMs,
            freshness: 0.5,
            title: f.name,
            sub: f.summary.length > 42 ? `${f.summary.slice(0, 41)}…` : f.summary,
            detail: f.summary,
        });
        for (const r of f.rules) {
            ruleById.set(r.id, { rule: r, feature: f });
            if (r.status === 'superseded')
                supersededRules += 1;
            else
                activeRules += 1;
            const rMs = parseTimestampMs(r.updatedAt || f.updatedAt);
            const isPivot = Boolean(r.supersedes);
            nodes.push({
                id: r.id,
                col: 2,
                kind: 'spec',
                badge: r.status === 'superseded' ? 'REPLACED' : isPivot ? 'CHANGED' : 'CURRENT',
                status: r.status,
                version: 1,
                priorVersions: [],
                date: formatShortDateLabel(r.updatedAt || f.updatedAt, rMs),
                timestampMs: rMs,
                freshness: 0.5,
                title: r.title,
                sub: r.how || (r.detail.length > 42 ? `${r.detail.slice(0, 41)}…` : r.detail),
                detail: r.detail,
            });
            if (r.status === 'active') {
                addEdge({
                    s: f.id,
                    t: r.id,
                    type: 'specifies',
                    label: r.how || r.title,
                    story: r.detail || `Behavioral rule inside ${f.name}.`,
                });
            }
            // Resolve symbols & files into Col 3 Code nodes
            const ruleCodeFiles = new Map();
            for (const symAnchor of r.symbols ?? []) {
                const res = resolveAnchorInDb(workspaceRoot, db, symAnchor);
                if (res.resolved && res.filePaths.length > 0) {
                    for (const fp of res.filePaths) {
                        const set = ruleCodeFiles.get(fp) ?? new Set();
                        for (const sn of res.symbolNames)
                            set.add(sn);
                        ruleCodeFiles.set(fp, set);
                    }
                }
            }
            for (const fileAnchor of r.files ?? []) {
                const fc = fileExistsOrGlobMatches(workspaceRoot, trackedFiles, fileAnchor);
                if (fc.exists) {
                    const key = fileAnchor.endsWith('/*') ? toPosixPath(fileAnchor) : fc.matchedPaths[0];
                    if (!ruleCodeFiles.has(key))
                        ruleCodeFiles.set(key, new Set());
                }
            }
            for (const [fp, symSet] of ruleCodeFiles.entries()) {
                const codeId = `code:${fp}`;
                let entry = codeNodeMap.get(codeId);
                if (!entry) {
                    const tracked = trackedFiles.get(fp);
                    let mtimeMs = tracked?.mtimeMs ?? 0;
                    if (!mtimeMs && !fp.endsWith('/*')) {
                        const abs = path.resolve(workspaceRoot, fp);
                        if (isPathInsideWorkspace(workspaceRoot, abs) && fs.existsSync(abs)) {
                            mtimeMs = fs.statSync(abs).mtimeMs;
                        }
                    }
                    entry = {
                        id: codeId,
                        filePath: fp,
                        symbols: new Set(),
                        tests: new Set(),
                        mtimeMs: mtimeMs || rMs,
                        ruleIds: new Set(),
                    };
                    codeNodeMap.set(codeId, entry);
                }
                for (const sn of symSet)
                    entry.symbols.add(sn);
                for (const t of r.tests ?? []) {
                    if (isVerifiedTestAnchor(workspaceRoot, db, trackedFiles, t)) {
                        entry.tests.add(t);
                    }
                }
                entry.ruleIds.add(r.id);
                if (r.status === 'active') {
                    const symPreview = [...symSet].slice(0, 2).join(', ');
                    addEdge({
                        s: r.id,
                        t: codeId,
                        type: 'implemented_by',
                        label: r.how || (symPreview ? `anchored to ${symPreview}` : `implemented in ${path.basename(fp)}`),
                        story: `${r.detail}${symPreview ? ` (Symbols: ${symPreview})` : ''}`,
                    });
                }
            }
        }
    }
    // 2. Wire same-column supersession edges AND compute stacked version chains (v2 -> v1)
    const supersededByMap = new Map(); // oldId -> newId
    const supersedesMap = new Map(); // newId -> oldId
    for (const { rule } of ruleById.values()) {
        if (rule.supersedes && ruleById.has(rule.supersedes) && rule.supersedes !== rule.id) {
            supersedesMap.set(rule.id, rule.supersedes);
            supersededByMap.set(rule.supersedes, rule.id);
            const oldRule = ruleById.get(rule.supersedes).rule;
            addEdge({
                s: rule.id,
                t: oldRule.id,
                type: 'supersedes',
                label: `replaced ${oldRule.title.slice(0, 24)}`,
                story: `${rule.title} replaced "${oldRule.title}": ${oldRule.detail || rule.detail}`,
            });
        }
        else if (rule.supersededBy && ruleById.has(rule.supersededBy) && rule.supersededBy !== rule.id) {
            supersedesMap.set(rule.supersededBy, rule.id);
            supersededByMap.set(rule.id, rule.supersededBy);
            const newRule = ruleById.get(rule.supersededBy).rule;
            addEdge({
                s: newRule.id,
                t: rule.id,
                type: 'supersedes',
                label: `replaced ${rule.title.slice(0, 24)}`,
                story: `${newRule.title} replaced "${rule.title}": ${rule.detail || newRule.detail}`,
            });
        }
    }
    // Attach priorVersions stack & version numbers to active spec nodes (cycle-safe)
    const graphNodeById = new Map(nodes.map((n) => [n.id, n]));
    for (const node of nodes) {
        if (node.kind !== 'spec' || node.status === 'superseded')
            continue;
        const chain = [];
        const seen = new Set([node.id]);
        let cur = supersedesMap.get(node.id);
        while (cur && !seen.has(cur) && ruleById.has(cur)) {
            seen.add(cur);
            chain.push(ruleById.get(cur).rule);
            cur = supersedesMap.get(cur);
        }
        if (chain.length > 0) {
            node.version = chain.length + 1;
            node.badge = `CHANGED · v${node.version}`;
            node.priorVersions = chain.map((oldRule, idx) => {
                const oldMs = parseTimestampMs(oldRule.updatedAt);
                const verNum = chain.length - idx;
                const oldGraphNode = graphNodeById.get(oldRule.id);
                if (oldGraphNode) {
                    oldGraphNode.version = verNum;
                    oldGraphNode.badge = `REPLACED · v${verNum}`;
                }
                return {
                    id: oldRule.id,
                    version: verNum,
                    title: oldRule.title,
                    date: formatShortDateLabel(oldRule.updatedAt, oldMs),
                    detail: oldRule.detail,
                    how: oldRule.how,
                };
            });
        }
    }
    // 3. Emit Col 3 Code Nodes + real AST CALLS edges between them!
    const fileToCodeId = new Map();
    for (const entry of codeNodeMap.values()) {
        fileToCodeId.set(entry.filePath, entry.id);
        const syms = [...entry.symbols];
        const tests = [...entry.tests];
        const shortName = entry.filePath.split('/').slice(-2).join('/');
        nodes.push({
            id: entry.id,
            col: 3,
            kind: 'ast',
            badge: 'CODE',
            date: formatShortDateLabel('', entry.mtimeMs),
            timestampMs: entry.mtimeMs,
            freshness: 0.5,
            title: shortName,
            sub: syms.length > 0 ? syms.slice(0, 2).join(' · ') : `${entry.ruleIds.size} linked rule(s)`,
            detail: `File: ${entry.filePath}${syms.length ? `\nSymbols: ${syms.join(', ')}` : ''}${tests.length ? `\nVerified tests: ${tests.join(', ')}` : ''}`,
        });
    }
    for (const entry of codeNodeMap.values()) {
        for (const symName of [...entry.symbols].slice(0, 4)) {
            const hood = db.getSymbolNeighborhood(symName, { limit: 8 });
            for (const callee of hood.callees) {
                const dstFile = toPosixPath(callee.dstFilePath);
                const dstCodeId = fileToCodeId.get(dstFile);
                if (dstCodeId && dstCodeId !== entry.id) {
                    addEdge({
                        s: entry.id,
                        t: dstCodeId,
                        type: 'calls',
                        label: `calls ${callee.dstName}`,
                        story: `${symName} in ${entry.filePath} calls ${callee.dstName} in ${dstFile} (from live .ast-graph/ast.db).`,
                    });
                }
            }
        }
    }
    // 4. Emit Col 0 Session Intent Nodes (from explicit overlay.sessions[] or synthesized from rule.sessions[])
    let sessionCount = 0;
    if (overlay.sessions && overlay.sessions.length > 0) {
        for (const s of overlay.sessions) {
            sessionCount += 1;
            const sid = `sess:${s.sessionId}`;
            const sMs = parseTimestampMs(s.date);
            nodes.push({
                id: sid,
                col: 0,
                kind: 'intent',
                badge: 'SESSION',
                date: formatShortDateLabel(s.date, sMs),
                timestampMs: sMs,
                freshness: 0.5,
                title: s.title,
                sub: s.how || (s.promptSummary.length > 40 ? `${s.promptSummary.slice(0, 39)}…` : s.promptSummary),
                detail: s.promptSummary || s.title,
                sessionRef: `${s.sessionId} (${s.date})`,
            });
            for (const fid of s.features) {
                if (featureById.has(fid)) {
                    addEdge({
                        s: sid,
                        t: fid,
                        type: 'motivated',
                        label: s.how || s.title,
                        story: s.promptSummary || s.title,
                    });
                }
            }
        }
    }
    else {
        // Synthesize Col 0 Session nodes from rule.sessions[] when overlay.sessions is omitted
        const synthMap = new Map();
        for (const f of overlay.features) {
            for (const r of f.rules) {
                for (const rawSid of r.sessions ?? []) {
                    const rMs = parseTimestampMs(r.updatedAt || f.updatedAt);
                    let item = synthMap.get(rawSid);
                    if (!item) {
                        item = {
                            sessionId: rawSid,
                            date: r.updatedAt || f.updatedAt,
                            ms: rMs,
                            features: new Set(),
                            titles: [],
                            hows: [],
                        };
                        synthMap.set(rawSid, item);
                    }
                    if (rMs > item.ms) {
                        item.ms = rMs;
                        item.date = r.updatedAt || f.updatedAt;
                    }
                    item.features.add(f.id);
                    if (!item.titles.includes(r.title))
                        item.titles.push(r.title);
                    if (r.how && !item.hows.includes(r.how))
                        item.hows.push(r.how);
                }
            }
        }
        for (const item of synthMap.values()) {
            sessionCount += 1;
            const sid = `sess:${item.sessionId}`;
            const title = item.titles[0] ?? `Session ${item.sessionId.slice(0, 8)}`;
            const how = item.hows[0] ?? title;
            nodes.push({
                id: sid,
                col: 0,
                kind: 'intent',
                badge: 'SESSION',
                date: formatShortDateLabel(item.date, item.ms),
                timestampMs: item.ms,
                freshness: 0.5,
                title,
                sub: item.titles.length > 1 ? `+${item.titles.length - 1} related rules` : how,
                detail: `Motivated rules: ${item.titles.join('; ')}`,
                sessionRef: `${item.sessionId} (${item.date})`,
            });
            for (const fid of item.features) {
                addEdge({
                    s: sid,
                    t: fid,
                    type: 'motivated',
                    label: how,
                    story: `Session ${item.sessionId} shaped ${featureById.get(fid)?.name ?? fid}: ${item.titles.join('; ')}`,
                });
            }
        }
    }
    // 5. Compute real normalized freshness (0.0 -> 1.0) across all timestamped nodes
    const validTs = nodes.map((n) => n.timestampMs).filter((t) => t > 0);
    const minTs = validTs.length > 0 ? Math.min(...validTs) : 0;
    const maxTs = validTs.length > 0 ? Math.max(...validTs) : 0;
    const span = Math.max(1, maxTs - minTs);
    for (const n of nodes) {
        if (n.timestampMs > 0 && maxTs > minTs) {
            n.freshness = Math.round(((n.timestampMs - minTs) / span) * 100) / 100;
        }
        else {
            n.freshness = 0.85;
        }
    }
    return {
        product: overlay.product || path.basename(workspaceRoot),
        workspaceName: path.basename(workspaceRoot),
        overlayPath: INTENT_OVERLAY_REL_PATH,
        generatedAt: new Date().toISOString(),
        minDateLabel: formatShortDateLabel('', minTs),
        maxDateLabel: formatShortDateLabel('', maxTs),
        stats: {
            sessions: sessionCount,
            features: overlay.features.length,
            activeRules,
            supersededRules,
            codeNodes: codeNodeMap.size,
            astTotalNodes: counts.nodes,
        },
        nodes,
        edges,
    };
}
function hasSymlinkSegment(baseDir, relPath) {
    const parts = toPosixPath(relPath).split('/').filter(Boolean);
    let cur = baseDir;
    for (const seg of parts) {
        cur = path.join(cur, seg);
        if (!fs.existsSync(cur)) {
            try {
                if (fs.lstatSync(cur).isSymbolicLink())
                    return true;
            }
            catch {
                // non-existent segment is safe to create under baseDir
            }
            break;
        }
        try {
            if (fs.lstatSync(cur).isSymbolicLink())
                return true;
        }
        catch {
            return true;
        }
    }
    return false;
}
function clipAtWord(text, maxLen) {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen)
        return clean;
    const slice = clean.slice(0, maxLen);
    const lastSpace = slice.lastIndexOf(' ');
    return `${(lastSpace > maxLen * 0.65 ? slice.slice(0, lastSpace) : slice).replace(/[,;:\s]+$/, '')}...`;
}
function joinClauses(items, maxItems = 2, maxLen = 280) {
    const joined = items
        .slice(0, maxItems)
        .map((s) => s.replace(/[.!?]+\s*$/, '').trim())
        .filter(Boolean)
        .join('; ');
    return clipAtWord(joined, maxLen);
}
function scanShippedFeatureSpecs(workspaceRoot) {
    const dirAbs = path.join(workspaceRoot, FEATURES_SPECS_DIR_REL_PATH);
    if (!fs.existsSync(dirAbs) || hasSymlinkSegment(workspaceRoot, FEATURES_SPECS_DIR_REL_PATH)) {
        return [];
    }
    const results = [];
    let entries;
    try {
        entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    }
    catch {
        return [];
    }
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md'))
            continue;
        const rel = `${FEATURES_SPECS_DIR_REL_PATH}/${entry.name}`;
        if (hasSymlinkSegment(workspaceRoot, rel))
            continue;
        const abs = path.join(dirAbs, entry.name);
        if (!isPathInsideWorkspace(workspaceRoot, abs))
            continue;
        try {
            const st = fs.lstatSync(abs);
            if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 256 * 1024)
                continue;
            const raw = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
            const lines = raw.split('\n');
            let title = '';
            let isShipped = false;
            for (const line of lines.slice(0, 16)) {
                if (!title) {
                    const h1 = line.match(/^#\s+(.+)$/);
                    if (h1)
                        title = h1[1].trim();
                }
                const stMatch = line.match(/\*\*Status:\*\*\s*([A-Za-z ]+)/i);
                if (stMatch && stMatch[1].trim().toLowerCase() === 'shipped') {
                    isShipped = true;
                }
            }
            if (!isShipped)
                continue;
            let section = '';
            const whyLines = [];
            const whatItDoes = [];
            for (const line of lines) {
                const h2 = line.match(/^##\s+(?:\d+\.\s*)?(.+)$/);
                if (h2) {
                    const h = h2[1].trim().toLowerCase();
                    section = h.includes('why')
                        ? 'why'
                        : h.includes('what it does')
                            ? 'what'
                            : '';
                    continue;
                }
                if (section === 'why' && line.trim() && !line.trim().startsWith('>')) {
                    whyLines.push(line.trim());
                }
                else if (section === 'what') {
                    const m = line.match(/^\s*[-*]\s+(.+)$/);
                    if (m && whatItDoes.length < 4)
                        whatItDoes.push(m[1].trim());
                }
            }
            results.push({
                relPath: rel,
                slug: path.basename(entry.name, '.md'),
                title: title || path.basename(entry.name, '.md'),
                why: clipAtWord(whyLines.join(' '), 260),
                whatItDoes,
            });
        }
        catch {
            // skip unreadable spec file
        }
    }
    results.sort((a, b) => a.title.localeCompare(b.title));
    return results;
}
function renderShippedFeaturesManagedBlock(workspaceRoot, db) {
    const report = buildFeaturesReport(workspaceRoot, db);
    const loaded = loadIntentOverlay(workspaceRoot);
    const rawById = new Map();
    if (loaded) {
        for (const f of loaded.features) {
            rawById.set(f.id, f);
        }
    }
    const shippedSpecs = scanShippedFeatureSpecs(workspaceRoot);
    const specByNormTitle = new Map();
    for (const s of shippedSpecs) {
        specByNormTitle.set(s.title.toLowerCase(), s);
    }
    const usedSpecSlugs = new Set();
    const lines = [SHIPPED_FEATURES_START];
    if (report.features.length > 0) {
        for (const feat of report.features) {
            const rawFeat = rawById.get(feat.id);
            const matchedSpec = specByNormTitle.get(feat.name.toLowerCase());
            if (matchedSpec)
                usedSpecSlugs.add(matchedSpec.slug);
            const specLink = matchedSpec
                ? ` ([spec](${matchedSpec.relPath.replace(/^docs\//i, '')}))`
                : '';
            lines.push(`### ${feat.name}${specLink}`);
            if (feat.summary) {
                lines.push('', feat.summary);
            }
            const activeRawRules = (rawFeat?.rules ?? []).filter((r) => r.status !== 'superseded');
            if (activeRawRules.length > 0) {
                lines.push('');
                for (const r of activeRawRules.slice(0, 10)) {
                    const howPart = r.how ? ` *(${r.how})*` : '';
                    const detailPart = r.detail && r.detail.toLowerCase() !== r.title.toLowerCase() ? `: ${r.detail}` : '';
                    lines.push(`- **${r.title}**${detailPart}${howPart}`);
                }
            }
            const metaParts = [];
            if (feat.activeRuleCount > 0) {
                metaParts.push(`${feat.activeRuleCount} active behavior${feat.activeRuleCount === 1 ? '' : 's'}`);
            }
            if (feat.coveringTests.length > 0) {
                metaParts.push(`${feat.coveringTests.length} covering test${feat.coveringTests.length === 1 ? '' : 's'}`);
            }
            if (feat.resolvedSymbolCount > 0) {
                metaParts.push(`${feat.resolvedSymbolCount} resolved AST symbol${feat.resolvedSymbolCount === 1 ? '' : 's'}`);
            }
            if (metaParts.length > 0) {
                lines.push('', `_Coverage: ${metaParts.join(' · ')}._`);
            }
            lines.push('');
        }
    }
    const extraShippedSpecs = shippedSpecs.filter((s) => !usedSpecSlugs.has(s.slug));
    if (extraShippedSpecs.length > 0) {
        if (report.features.length > 0) {
            lines.push('### Shipped Feature Specs', '');
        }
        for (const s of extraShippedSpecs) {
            const relFromDocs = s.relPath.replace(/^docs\//i, '');
            lines.push(`- **[${s.title}](${relFromDocs})**`);
            if (s.why)
                lines.push(`  - **Why:** ${s.why}`);
            if (s.whatItDoes.length > 0) {
                lines.push(`  - **What it does:** ${joinClauses(s.whatItDoes, 2, 280)}`);
            }
        }
        lines.push('');
    }
    if (report.features.length === 0 && extraShippedSpecs.length === 0) {
        lines.push('_No shipped features captured in `.intent-graph/overlay.json` or shipped `docs/features/*.md` yet. Run `/ast-graph:capture` or `ast-graph sync-features` after capturing product features._');
    }
    else {
        while (lines.length > 1 && lines[lines.length - 1] === '')
            lines.pop();
    }
    lines.push(SHIPPED_FEATURES_END);
    return {
        block: lines.join('\n'),
        hasOverlay: report.hasOverlay,
        overlayFeatureCount: report.features.length,
        shippedSpecCount: shippedSpecs.length,
    };
}
/**
 * Syncs shipped product features from `.intent-graph/overlay.json` (and shipped
 * `docs/features/*.md` specs) into the managed `ast-graph:shipped-features` section
 * of `<workspace>/docs/FEATURES.md`, preserving hand-written prose and `speculative-dev`'s
 * planned-features block untouched.
 */
export function syncFeaturesMarkdown(workspaceRoot, db, options = {}) {
    const rawRel = (options.outRelPath || FEATURES_MD_REL_PATH).trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rawRel || rawRel.startsWith('/') || hasTraversalSegment(rawRel) || !/\.md$/i.test(rawRel)) {
        throw new Error(`Invalid features markdown output path: "${rawRel}" (expected repo-relative .md path).`);
    }
    if (hasSymlinkSegment(workspaceRoot, rawRel)) {
        throw new Error(`Refusing to write through symlink path: "${rawRel}".`);
    }
    const outAbs = path.resolve(workspaceRoot, rawRel);
    if (!isPathInsideWorkspace(workspaceRoot, outAbs)) {
        throw new Error(`Output path "${rawRel}" escapes workspace root.`);
    }
    const rendered = renderShippedFeaturesManagedBlock(workspaceRoot, db);
    const exists = fs.existsSync(outAbs);
    const prevContent = exists ? fs.readFileSync(outAbs, 'utf8') : '';
    let nextContent;
    if (exists) {
        const normalized = prevContent.replace(/\r\n/g, '\n');
        const startIdx = normalized.indexOf(SHIPPED_FEATURES_START);
        const endIdx = normalized.indexOf(SHIPPED_FEATURES_END);
        if (startIdx >= 0 && endIdx > startIdx) {
            nextContent = `${normalized.slice(0, startIdx)}${rendered.block}${normalized.slice(endIdx + SHIPPED_FEATURES_END.length)}`;
        }
        else {
            nextContent = `${normalized.trimEnd()}\n\n## Shipped Features\n\n${rendered.block}\n`;
        }
    }
    else {
        const repoName = path.basename(workspaceRoot);
        nextContent = [
            `# ${repoName} Features & Capabilities`,
            '',
            '> Human-browsable catalog of shipped features, planned initiatives, and detailed specs (each capturing **Why**, **What It Does**, and a **Detailed Checklist**). For all open tasks including bugs, polish, and tech debt, see [docs/BACKLOG.md](BACKLOG.md).',
            '',
            '## Shipped Features',
            '',
            rendered.block,
            '',
            '## In-Progress & Planned Features',
            '',
            PLANNED_FEATURES_START,
            '_No planned feature specs recorded in `docs/features/` yet._',
            PLANNED_FEATURES_END,
            '',
            '## Other Work (Bugs, Polish & Roadmap)',
            '',
            '- Open bugs, polish, infrastructure, and non-feature backlog items are tracked in [docs/BACKLOG.md](BACKLOG.md).',
            '- Individual feature & task specs live in [`docs/features/`](features/).',
            '',
        ].join('\n');
    }
    const changed = nextContent !== prevContent.replace(/\r\n/g, '\n');
    const checkOnly = Boolean(options.checkOnly);
    let written = false;
    if (changed && !checkOnly) {
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        const tmpPath = `${outAbs}.ast-feat-${process.pid}-${Date.now()}.tmp`;
        try {
            fs.writeFileSync(tmpPath, nextContent, 'utf8');
            fs.renameSync(tmpPath, outAbs);
            written = true;
        }
        catch (err) {
            try {
                if (fs.existsSync(tmpPath))
                    fs.unlinkSync(tmpPath);
            }
            catch {
                // ignore cleanup error
            }
            throw err;
        }
    }
    return {
        workspaceRoot,
        outPath: outAbs,
        relPath: rawRel,
        hasOverlay: rendered.hasOverlay,
        overlayFeatureCount: rendered.overlayFeatureCount,
        shippedSpecCount: rendered.shippedSpecCount,
        changed,
        written,
        checkOnly,
        upToDate: !changed,
    };
}
//# sourceMappingURL=intent-overlay.js.map