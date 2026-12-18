import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { isExcludedSubtree } from '../repo-boundary.js';
import { isIgnoredAssetPath, isLikelyMinifiedAssetFile } from '../candidate-files.js';
function computeCyclomaticComplexity(node) {
    let complexity = 1;
    const visit = (n) => {
        switch (n.kind) {
            case ts.SyntaxKind.IfStatement:
            case ts.SyntaxKind.ForStatement:
            case ts.SyntaxKind.ForInStatement:
            case ts.SyntaxKind.ForOfStatement:
            case ts.SyntaxKind.WhileStatement:
            case ts.SyntaxKind.DoStatement:
            case ts.SyntaxKind.CaseClause:
            case ts.SyntaxKind.CatchClause:
            case ts.SyntaxKind.ConditionalExpression:
                complexity += 1;
                break;
            case ts.SyntaxKind.BinaryExpression: {
                const bin = n;
                if (bin.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
                    bin.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
                    bin.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
                    complexity += 1;
                }
                break;
            }
            default:
                break;
        }
        ts.forEachChild(n, visit);
    };
    ts.forEachChild(node, visit);
    return complexity;
}
function hasExportModifier(node) {
    if (!ts.canHaveModifiers(node))
        return false;
    const mods = ts.getModifiers(node);
    if (!mods)
        return false;
    return mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword);
}
/**
 * Class/interface members carry no `export` keyword, so visibility is derived from
 * access modifiers: `private`/`protected` members and ECMAScript `#private` names are
 * not part of the public surface.
 */
export function isPublicMember(node) {
    const named = node;
    if (named.name && ts.isPrivateIdentifier(named.name))
        return false;
    if (!ts.canHaveModifiers(node))
        return true;
    const mods = ts.getModifiers(node);
    if (!mods)
        return true;
    return !mods.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword);
}
function getJSDocComment(node, sourceFile) {
    const fullText = sourceFile.getFullText();
    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());
    if (!ranges || ranges.length === 0)
        return '';
    const last = ranges[ranges.length - 1];
    const raw = fullText.slice(last.pos, last.end);
    if (!raw.startsWith('/**'))
        return '';
    return raw
        .replace(/^\/\*\*/, '')
        .replace(/\*\/$/, '')
        .split('\n')
        .map((line) => line.replace(/^\s*\*\s?/, '').trim())
        .filter(Boolean)
        .join(' ')
        .slice(0, 400);
}
function isZodInitializerText(text, varName) {
    const normalized = text.replace(/\s+/g, '');
    if (normalized.startsWith('z.') ||
        normalized.includes('z.object(') ||
        normalized.includes('z.discriminatedUnion(') ||
        normalized.includes('z.union(') ||
        normalized.includes('z.enum(') ||
        normalized.includes('z.array(') ||
        normalized.includes('z.string(') ||
        normalized.includes('z.number(')) {
        return true;
    }
    if (varName.endsWith('Schema') &&
        (normalized.endsWith('Schema') ||
            normalized.includes('.refine(') ||
            normalized.includes('.superRefine('))) {
        return true;
    }
    return false;
}
export class TypeScriptCompilerAdapter {
    name = 'typescript';
    languages = ['typescript', 'javascript'];
    supportsFile(filePath) {
        const norm = filePath.replace(/\\/g, '/');
        if (norm.includes('node_modules') ||
            norm.includes('/dist/') ||
            norm.startsWith('dist/') ||
            norm.includes('/build/') ||
            norm.startsWith('build/') ||
            norm.includes('/site/') ||
            norm.startsWith('site/') ||
            norm.includes('.venv') ||
            norm.includes('.ast-graph') ||
            norm.endsWith('.d.ts') ||
            norm.endsWith('.min.js') ||
            isIgnoredAssetPath(norm)) {
            return false;
        }
        return (norm.endsWith('.ts') ||
            norm.endsWith('.tsx') ||
            norm.endsWith('.js') ||
            norm.endsWith('.jsx') ||
            norm.endsWith('.mjs') ||
            norm.endsWith('.cjs'));
    }
    discoverWorkspacePackages(workspaceRoot) {
        const pkgs = [];
        for (const group of ['packages', 'apps', 'tools', 'plugins']) {
            const groupDir = path.join(workspaceRoot, group);
            if (!fs.existsSync(groupDir))
                continue;
            for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
                if (!entry.isDirectory())
                    continue;
                const absDir = path.join(groupDir, entry.name);
                if (isExcludedSubtree(absDir, workspaceRoot))
                    continue;
                const pkgJsonPath = path.join(absDir, 'package.json');
                if (!fs.existsSync(pkgJsonPath))
                    continue;
                try {
                    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
                    const relDir = path.relative(workspaceRoot, absDir).split(path.sep).join('/');
                    const entryCandidates = [
                        'src/index.ts',
                        'src/index.tsx',
                        'src/main.tsx',
                        'src/main.ts',
                        'src/App.tsx',
                        'src/server.ts',
                        'src/app.ts',
                        'index.ts',
                        'index.tsx',
                    ];
                    const foundEntry = entryCandidates.find((rel) => fs.existsSync(path.join(absDir, rel))) ?? 'src/index.ts';
                    const entryRelPath = `${relDir}/${foundEntry}`;
                    pkgs.push({
                        name: parsed.name ?? `@warehouse/${entry.name}`,
                        version: parsed.version ?? '0.1.0',
                        relDir,
                        absDir,
                        entryRelPath,
                    });
                }
                catch {
                    // Ignore malformed package.json
                }
            }
        }
        if (pkgs.length === 0) {
            const rootPkgJson = path.join(workspaceRoot, 'package.json');
            let pkgName = path.basename(workspaceRoot);
            let pkgVersion = '0.1.0';
            if (fs.existsSync(rootPkgJson)) {
                try {
                    const parsed = JSON.parse(fs.readFileSync(rootPkgJson, 'utf8'));
                    if (parsed.name)
                        pkgName = parsed.name;
                    if (parsed.version)
                        pkgVersion = parsed.version;
                }
                catch {
                    // Ignore
                }
            }
            pkgs.push({
                name: pkgName,
                version: pkgVersion,
                relDir: '.',
                absDir: workspaceRoot,
                entryRelPath: 'src/index.ts',
            });
        }
        return pkgs;
    }
    discoverAllSourceFiles(workspaceRoot) {
        const results = [];
        const skipDirs = new Set([
            'node_modules',
            'dist',
            'dist-release',
            'build',
            'artifacts',
            '.cross-reviews',
            'site',
            '.git',
            '.godot',
            '.venv',
            'venv',
            '__pycache__',
            '.wireit',
            '.ast-graph',
            'out',
            '.terraform',
            '.cache',
        ]);
        const walk = (dir) => {
            if (!fs.existsSync(dir))
                return;
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (skipDirs.has(entry.name)) {
                    continue;
                }
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (isExcludedSubtree(fullPath))
                        continue;
                    walk(fullPath);
                }
                else if (entry.isFile()) {
                    const relPath = path.relative(workspaceRoot, fullPath).split(path.sep).join('/');
                    if (this.supportsFile(relPath) && !isLikelyMinifiedAssetFile(fullPath)) {
                        results.push(fullPath);
                    }
                }
            }
        };
        walk(workspaceRoot);
        return results.sort();
    }
    extract(workspaceRoot, targetFiles) {
        const resolvedRoot = path.resolve(workspaceRoot);
        const pkgs = this.discoverWorkspacePackages(resolvedRoot);
        const allFiles = this.discoverAllSourceFiles(resolvedRoot);
        const targetRelSet = targetFiles
            ? new Set(targetFiles.map((f) => path.isAbsolute(f)
                ? path.relative(resolvedRoot, f).split(path.sep).join('/')
                : f.replace(/^\.\//, '').split(path.sep).join('/')))
            : null;
        const findPkgForRelPath = (relPath) => {
            for (const p of pkgs) {
                if (relPath === p.relDir || relPath.startsWith(`${p.relDir}/`)) {
                    return p;
                }
            }
            return {
                name: 'warehouse-root',
                version: '0.1.0',
                relDir: '.',
                absDir: resolvedRoot,
                entryRelPath: relPath,
            };
        };
        // Map dist/*.d.ts paths back to src/*.ts paths if TypeScript resolves to built declarations
        const normalizeDeclFilePath = (absOrRelPath) => {
            const rel = (path.isAbsolute(absOrRelPath) ? path.relative(resolvedRoot, absOrRelPath) : absOrRelPath)
                .split(path.sep)
                .join('/');
            const distMatch = rel.match(/^(packages|apps|tools)\/([^/]+)\/dist\/(.+)\.d\.ts$/);
            if (distMatch) {
                const candidateSrc = `${distMatch[1]}/${distMatch[2]}/src/${distMatch[3]}.ts`;
                if (fs.existsSync(path.join(resolvedRoot, candidateSrc))) {
                    return candidateSrc;
                }
            }
            return rel;
        };
        // Build path mappings so @warehouse/* imports resolve directly to source .ts files
        const pathsMap = {};
        for (const p of pkgs) {
            pathsMap[p.name] = [path.join(resolvedRoot, p.entryRelPath)];
        }
        const compilerOptions = {
            target: ts.ScriptTarget.ES2023,
            module: ts.ModuleKind.NodeNext,
            moduleResolution: ts.ModuleResolutionKind.NodeNext,
            allowJs: true,
            checkJs: false,
            jsx: ts.JsxEmit.Preserve,
            strict: true,
            skipLibCheck: true,
            esModuleInterop: true,
            resolveJsonModule: true,
            baseUrl: resolvedRoot,
            paths: pathsMap,
        };
        const program = ts.createProgram(allFiles, compilerOptions);
        const checker = program.getTypeChecker();
        const filesBatch = [];
        const nodesMap = new Map();
        const edgesMap = new Map();
        const diagnosticsBatch = [];
        const addNode = (node) => {
            nodesMap.set(node.id, node);
        };
        const addEdge = (edge) => {
            if (!edge.srcId || !edge.dstId || edge.srcId === edge.dstId)
                return;
            const key = `${edge.srcId}|${edge.dstId}|${edge.kind}|${edge.filePath}|${edge.line}`;
            if (!edgesMap.has(key)) {
                edgesMap.set(key, edge);
            }
        };
        // Emit WorkspacePackage nodes on full sync (or for packages touched in incremental sync)
        for (const p of pkgs) {
            const pkgNodeId = `scip-ts npm ${p.name} ${p.version} package#`;
            addNode({
                id: pkgNodeId,
                kind: 'WorkspacePackage',
                name: p.name,
                qualifiedName: p.name,
                packageName: p.name,
                filePath: `${p.relDir}/package.json`,
                language: 'typescript',
                startLine: 1,
                startCol: 1,
                endLine: 1,
                endCol: 1,
                signature: `package ${p.name}@${p.version}`,
                docstring: `Workspace package ${p.name} at ${p.relDir}`,
                exported: true,
                complexity: 1,
                labels: ['WorkspacePackage'],
                properties: { version: p.version, relDir: p.relDir },
            });
        }
        const makeFileScipId = (pkg, relFile) => `scip-ts npm ${pkg.name} ${pkg.version} ${relFile}/`;
        const makeSymbolScipId = (pkg, relFile, descriptor) => `scip-ts npm ${pkg.name} ${pkg.version} ${relFile}/${descriptor}`;
        // Map ts.Declaration -> SCIP URI across all source files so call sites resolve accurately
        const declToScipId = new Map();
        const propertyScipByName = new Map();
        const registerPropertyScip = (propName, scipId) => {
            let list = propertyScipByName.get(propName);
            if (!list) {
                list = [];
                propertyScipByName.set(propName, list);
            }
            if (!list.includes(scipId)) {
                list.push(scipId);
            }
        };
        const registerFileDeclarations = (sf) => {
            const absPath = path.resolve(sf.fileName);
            const relPath = normalizeDeclFilePath(absPath);
            if (!this.supportsFile(relPath))
                return;
            const pkg = findPkgForRelPath(relPath);
            const visitDecl = (node, containerName) => {
                if (ts.isFunctionDeclaration(node) && node.name) {
                    const name = node.name.text;
                    const desc = containerName ? `${containerName}#${name}().` : `${name}().`;
                    declToScipId.set(node, makeSymbolScipId(pkg, relPath, desc));
                    ts.forEachChild(node, (child) => visitDecl(child, name));
                    return;
                }
                else if (ts.isClassDeclaration(node) && node.name) {
                    const className = node.name.text;
                    declToScipId.set(node, makeSymbolScipId(pkg, relPath, `${className}#`));
                    for (const member of node.members) {
                        visitDecl(member, className);
                    }
                    return;
                }
                else if (ts.isInterfaceDeclaration(node) && node.name) {
                    const ifaceName = node.name.text;
                    declToScipId.set(node, makeSymbolScipId(pkg, relPath, `${ifaceName}#`));
                    for (const member of node.members) {
                        visitDecl(member, ifaceName);
                    }
                    return;
                }
                else if (ts.isMethodDeclaration(node) && node.name && containerName) {
                    const methodName = node.name.getText(sf);
                    declToScipId.set(node, makeSymbolScipId(pkg, relPath, `${containerName}#${methodName}().`));
                    ts.forEachChild(node, (child) => visitDecl(child, `${containerName}.${methodName}`));
                    return;
                }
                else if ((ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) &&
                    node.name &&
                    containerName) {
                    const propName = node.name.getText(sf);
                    const propId = makeSymbolScipId(pkg, relPath, `${containerName}#${propName}.`);
                    declToScipId.set(node, propId);
                    registerPropertyScip(propName, propId);
                }
                else if (ts.isPropertyAssignment(node) &&
                    ts.isIdentifier(node.name) &&
                    containerName &&
                    node.parent &&
                    ts.isObjectLiteralExpression(node.parent) &&
                    node.parent.parent &&
                    ts.isCallExpression(node.parent.parent) &&
                    node.parent.parent.expression.getText(sf).includes('object')) {
                    const propName = node.name.text;
                    const propId = makeSymbolScipId(pkg, relPath, `${containerName}#${propName}.`);
                    declToScipId.set(node, propId);
                    registerPropertyScip(propName, propId);
                }
                else if (ts.isTypeAliasDeclaration(node) && node.name) {
                    const typeName = node.name.text;
                    declToScipId.set(node, makeSymbolScipId(pkg, relPath, `${typeName}#`));
                    ts.forEachChild(node, (child) => visitDecl(child, typeName));
                    return;
                }
                else if (ts.isEnumDeclaration(node) && node.name) {
                    declToScipId.set(node, makeSymbolScipId(pkg, relPath, `${node.name.text}#`));
                }
                else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
                    const varName = node.name.text;
                    const initText = node.initializer ? node.initializer.getText(sf) : '';
                    const isZod = isZodInitializerText(initText, varName);
                    const isFuncLike = node.initializer &&
                        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer));
                    const desc = containerName
                        ? isFuncLike
                            ? `${containerName}#${varName}().`
                            : `${containerName}#${varName}.`
                        : isFuncLike
                            ? `${varName}().`
                            : `${varName}.`;
                    declToScipId.set(node, makeSymbolScipId(pkg, relPath, desc));
                    if ((isZod || isFuncLike) && node.initializer) {
                        ts.forEachChild(node.initializer, (child) => visitDecl(child, varName));
                        return;
                    }
                }
                ts.forEachChild(node, (child) => visitDecl(child, containerName));
            };
            ts.forEachChild(sf, (child) => visitDecl(child));
        };
        for (const sf of program.getSourceFiles()) {
            if (!sf.isDeclarationFile) {
                registerFileDeclarations(sf);
            }
        }
        const resolveTargetDeclarationScip = (sym, fallbackPropName, currentRelPath) => {
            const fallbackPropertyLookup = (propName, preferredRelPath) => {
                if (!propName)
                    return null;
                const matches = propertyScipByName.get(propName);
                if (!matches || matches.length === 0)
                    return null;
                if (preferredRelPath) {
                    const sameFileMatch = matches.find((m) => m.includes(`/${preferredRelPath}/`));
                    if (sameFileMatch)
                        return sameFileMatch;
                    const pkg = findPkgForRelPath(preferredRelPath);
                    const samePkgMatch = matches.find((m) => m.includes(` ${pkg.name} `));
                    if (samePkgMatch)
                        return samePkgMatch;
                }
                return matches[0] ?? null;
            };
            if (!sym) {
                return fallbackPropertyLookup(fallbackPropName, currentRelPath);
            }
            let resolvedSym = sym;
            if (resolvedSym.flags & ts.SymbolFlags.Alias) {
                try {
                    resolvedSym = checker.getAliasedSymbol(resolvedSym);
                }
                catch {
                    // Keep original symbol if alias cannot be resolved
                }
            }
            const decls = resolvedSym.getDeclarations();
            if (!decls || decls.length === 0) {
                return fallbackPropertyLookup(fallbackPropName || resolvedSym.getName(), currentRelPath);
            }
            for (const decl of decls) {
                const direct = declToScipId.get(decl);
                if (direct)
                    return direct;
                // If declaration came from a dist/*.d.ts file or external module, map back to canonical source SCIP URI
                const declSf = decl.getSourceFile();
                const relPath = normalizeDeclFilePath(declSf.fileName);
                if (!relPath || relPath.startsWith('..') || relPath.includes('node_modules')) {
                    continue;
                }
                const pkg = findPkgForRelPath(relPath);
                const symName = resolvedSym.getName();
                if (!symName || symName === '__type' || symName === 'default')
                    continue;
                if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl)) {
                    const parent = decl.parent;
                    if ((ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent)) && parent.name) {
                        return makeSymbolScipId(pkg, relPath, `${parent.name.text}#${symName}().`);
                    }
                    return makeSymbolScipId(pkg, relPath, `${symName}().`);
                }
                if (ts.isPropertyDeclaration(decl) || ts.isPropertySignature(decl) || ts.isPropertyAssignment(decl)) {
                    const parent = decl.parent;
                    if ((ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent)) && parent.name) {
                        return makeSymbolScipId(pkg, relPath, `${parent.name.text}#${symName}.`);
                    }
                    if (parent && ts.isTypeLiteralNode(parent) && parent.parent && ts.isTypeAliasDeclaration(parent.parent)) {
                        return makeSymbolScipId(pkg, relPath, `${parent.parent.name.text}#${symName}.`);
                    }
                    const matchedProp = fallbackPropertyLookup(symName, relPath);
                    if (matchedProp)
                        return matchedProp;
                }
                if (ts.isClassDeclaration(decl) || ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) {
                    return makeSymbolScipId(pkg, relPath, `${symName}#`);
                }
                if (ts.isVariableDeclaration(decl)) {
                    return makeSymbolScipId(pkg, relPath, `${symName}.`);
                }
            }
            return fallbackPropertyLookup(fallbackPropName || resolvedSym.getName(), currentRelPath);
        };
        const resolveModuleSpecifierToFileScip = (containingFileAbs, moduleSpec) => {
            // Check workspace package match first
            for (const p of pkgs) {
                if (moduleSpec === p.name || moduleSpec.startsWith(`${p.name}/`)) {
                    return {
                        fileScipId: makeFileScipId(p, p.entryRelPath),
                        targetRelPath: p.entryRelPath,
                    };
                }
            }
            if (moduleSpec.startsWith('.')) {
                const dir = path.dirname(containingFileAbs);
                const rawTarget = path.resolve(dir, moduleSpec);
                const candidates = [
                    rawTarget,
                    rawTarget.replace(/\.js$/, '.ts'),
                    rawTarget.replace(/\.js$/, '.tsx'),
                    rawTarget.replace(/\.jsx$/, '.tsx'),
                    rawTarget.replace(/\.mjs$/, '.ts'),
                    `${rawTarget}.ts`,
                    `${rawTarget}.tsx`,
                    `${rawTarget}.js`,
                    `${rawTarget}.jsx`,
                    path.join(rawTarget, 'index.ts'),
                    path.join(rawTarget, 'index.tsx'),
                    path.join(rawTarget, 'index.js'),
                ];
                for (const cand of candidates) {
                    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
                        const rel = normalizeDeclFilePath(cand);
                        const pkg = findPkgForRelPath(rel);
                        return {
                            fileScipId: makeFileScipId(pkg, rel),
                            targetRelPath: rel,
                        };
                    }
                }
            }
            return null;
        };
        // Process each target file
        for (const sf of program.getSourceFiles()) {
            if (sf.isDeclarationFile)
                continue;
            const absPath = path.resolve(sf.fileName);
            const relPath = normalizeDeclFilePath(absPath);
            if (!this.supportsFile(relPath))
                continue;
            if (targetRelSet && !targetRelSet.has(relPath))
                continue;
            if (!fs.existsSync(absPath))
                continue;
            const stat = fs.statSync(absPath);
            const content = fs.readFileSync(absPath, 'utf8');
            const sha256 = crypto.createHash('sha256').update(content).digest('hex');
            const lineCount = content.split('\n').length;
            const pkg = findPkgForRelPath(relPath);
            const language = relPath.endsWith('.mjs') ||
                relPath.endsWith('.cjs') ||
                relPath.endsWith('.js') ||
                relPath.endsWith('.jsx')
                ? 'javascript'
                : 'typescript';
            const isTestFile = relPath.endsWith('.test.ts') ||
                relPath.endsWith('.test.tsx') ||
                relPath.endsWith('.spec.ts') ||
                relPath.endsWith('.spec.tsx') ||
                relPath.endsWith('.test.js') ||
                relPath.endsWith('.test.jsx') ||
                relPath.endsWith('.spec.js') ||
                relPath.includes('/test/') ||
                relPath.includes('/__tests__/');
            filesBatch.push({
                filePath: relPath,
                packageName: pkg.name,
                language,
                sha256,
                mtimeMs: stat.mtimeMs,
                sizeBytes: stat.size,
                lineCount,
            });
            const pkgNodeId = `scip-ts npm ${pkg.name} ${pkg.version} package#`;
            const fileNodeId = makeFileScipId(pkg, relPath);
            addNode({
                id: fileNodeId,
                kind: 'File',
                name: path.basename(relPath),
                qualifiedName: relPath,
                packageName: pkg.name,
                filePath: relPath,
                language,
                startLine: 1,
                startCol: 1,
                endLine: lineCount,
                endCol: 1,
                signature: `file ${relPath}`,
                docstring: `Source file ${relPath} in ${pkg.name}`,
                exported: true,
                complexity: 1,
                labels: isTestFile ? ['File', 'TestFile'] : ['File'],
                properties: { sizeBytes: stat.size, lineCount },
            });
            addEdge({
                srcId: pkgNodeId,
                dstId: fileNodeId,
                kind: 'CONTAINS',
                filePath: relPath,
                line: 1,
                col: 1,
                weight: 1,
                properties: {},
            });
            const posToLineCol = (pos) => {
                const lc = sf.getLineAndCharacterOfPosition(pos);
                return { line: lc.line + 1, col: lc.character + 1 };
            };
            const importedFileScipIds = [];
            // Walk AST keeping a stack of enclosing symbol IDs (including TestSuite / TestCase)
            const symbolStack = [
                { id: fileNodeId, kind: 'File', name: path.basename(relPath) },
            ];
            const currentEnclosing = () => symbolStack[symbolStack.length - 1];
            const currentTestContext = () => {
                for (let i = symbolStack.length - 1; i >= 0; i--) {
                    const item = symbolStack[i];
                    if (item.kind === 'TestCase' || item.kind === 'TestSuite') {
                        return item;
                    }
                }
                return null;
            };
            const visitNode = (node) => {
                const startPos = posToLineCol(node.getStart(sf));
                const endPos = posToLineCol(node.getEnd());
                // 1. Imports & Re-exports
                if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
                    const spec = node.moduleSpecifier.text;
                    const resolved = resolveModuleSpecifierToFileScip(absPath, spec);
                    if (resolved) {
                        importedFileScipIds.push(resolved.fileScipId);
                        addEdge({
                            srcId: fileNodeId,
                            dstId: resolved.fileScipId,
                            kind: 'IMPORTS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: { specifier: spec },
                        });
                        if (isTestFile && !resolved.targetRelPath.endsWith('.test.ts')) {
                            addEdge({
                                srcId: fileNodeId,
                                dstId: resolved.fileScipId,
                                kind: 'TESTS_FILE',
                                filePath: relPath,
                                line: startPos.line,
                                col: startPos.col,
                                weight: 1,
                                properties: {},
                            });
                        }
                    }
                }
                else if (ts.isExportDeclaration(node) &&
                    node.moduleSpecifier &&
                    ts.isStringLiteral(node.moduleSpecifier)) {
                    const spec = node.moduleSpecifier.text;
                    const resolved = resolveModuleSpecifierToFileScip(absPath, spec);
                    if (resolved) {
                        addEdge({
                            srcId: fileNodeId,
                            dstId: resolved.fileScipId,
                            kind: 'IMPORTS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: { reexport: true, specifier: spec },
                        });
                        addEdge({
                            srcId: fileNodeId,
                            dstId: resolved.fileScipId,
                            kind: 'EXPORTS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: { reexport: true },
                        });
                    }
                }
                // 2. Declarations (Function, Class, Interface, Method, Property, TypeAlias, Enum, Variable/ZodSchema)
                if (ts.isFunctionDeclaration(node) && node.name) {
                    const fnName = node.name.text;
                    const enclosing = currentEnclosing();
                    const containerPrefix = enclosing.kind !== 'File' ? `${enclosing.name}#` : '';
                    const fnId = declToScipId.get(node) ?? makeSymbolScipId(pkg, relPath, `${containerPrefix}${fnName}().`);
                    const exported = hasExportModifier(node);
                    const sigText = node
                        .getText(sf)
                        .split('{')[0]
                        ?.replace(/\s+/g, ' ')
                        .trim()
                        .slice(0, 240) ?? `function ${fnName}()`;
                    const doc = getJSDocComment(node, sf);
                    const comp = computeCyclomaticComplexity(node);
                    const qualName = enclosing.kind !== 'File' ? `${pkg.name}/${enclosing.name}.${fnName}` : `${pkg.name}/${fnName}`;
                    addNode({
                        id: fnId,
                        kind: 'Function',
                        name: fnName,
                        qualifiedName: qualName,
                        packageName: pkg.name,
                        filePath: relPath,
                        language,
                        startLine: startPos.line,
                        startCol: startPos.col,
                        endLine: endPos.line,
                        endCol: endPos.col,
                        signature: sigText,
                        docstring: doc,
                        exported,
                        complexity: comp,
                        labels: ['Function'],
                        properties: {},
                    });
                    addEdge({
                        srcId: enclosing.id,
                        dstId: fnId,
                        kind: 'CONTAINS',
                        filePath: relPath,
                        line: startPos.line,
                        col: startPos.col,
                        weight: 1,
                        properties: {},
                    });
                    if (exported) {
                        addEdge({
                            srcId: fileNodeId,
                            dstId: fnId,
                            kind: 'EXPORTS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: {},
                        });
                    }
                    symbolStack.push({ id: fnId, kind: 'Function', name: fnName });
                    ts.forEachChild(node, visitNode);
                    symbolStack.pop();
                    return;
                }
                if (ts.isClassDeclaration(node) && node.name) {
                    const className = node.name.text;
                    const classId = declToScipId.get(node) ?? makeSymbolScipId(pkg, relPath, `${className}#`);
                    const exported = hasExportModifier(node);
                    const doc = getJSDocComment(node, sf);
                    addNode({
                        id: classId,
                        kind: 'Class',
                        name: className,
                        qualifiedName: `${pkg.name}/${className}`,
                        packageName: pkg.name,
                        filePath: relPath,
                        language,
                        startLine: startPos.line,
                        startCol: startPos.col,
                        endLine: endPos.line,
                        endCol: endPos.col,
                        signature: `class ${className}`,
                        docstring: doc,
                        exported,
                        complexity: computeCyclomaticComplexity(node),
                        labels: ['Class'],
                        properties: {},
                    });
                    addEdge({
                        srcId: currentEnclosing().id,
                        dstId: classId,
                        kind: 'CONTAINS',
                        filePath: relPath,
                        line: startPos.line,
                        col: startPos.col,
                        weight: 1,
                        properties: {},
                    });
                    if (exported) {
                        addEdge({
                            srcId: fileNodeId,
                            dstId: classId,
                            kind: 'EXPORTS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: {},
                        });
                    }
                    // Heritage clauses (EXTENDS / IMPLEMENTS)
                    if (node.heritageClauses) {
                        for (const hc of node.heritageClauses) {
                            const edgeKind = hc.token === ts.SyntaxKind.ExtendsKeyword ? 'EXTENDS' : 'IMPLEMENTS';
                            for (const typeNode of hc.types) {
                                const sym = checker.getSymbolAtLocation(typeNode.expression);
                                const targetId = resolveTargetDeclarationScip(sym);
                                if (targetId) {
                                    addEdge({
                                        srcId: classId,
                                        dstId: targetId,
                                        kind: edgeKind,
                                        filePath: relPath,
                                        line: startPos.line,
                                        col: startPos.col,
                                        weight: 1,
                                        properties: {},
                                    });
                                }
                            }
                        }
                    }
                    symbolStack.push({ id: classId, kind: 'Class', name: className });
                    ts.forEachChild(node, visitNode);
                    symbolStack.pop();
                    return;
                }
                if (ts.isMethodDeclaration(node) && node.name) {
                    const methodName = node.name.getText(sf);
                    const enclosing = currentEnclosing();
                    const methodId = declToScipId.get(node) ??
                        makeSymbolScipId(pkg, relPath, `${enclosing.name}#${methodName}().`);
                    const sigText = node
                        .getText(sf)
                        .split('{')[0]
                        ?.replace(/\s+/g, ' ')
                        .trim()
                        .slice(0, 240) ?? `${enclosing.name}.${methodName}()`;
                    addNode({
                        id: methodId,
                        kind: 'Method',
                        name: methodName,
                        qualifiedName: `${enclosing.name}.${methodName}`,
                        packageName: pkg.name,
                        filePath: relPath,
                        language,
                        startLine: startPos.line,
                        startCol: startPos.col,
                        endLine: endPos.line,
                        endCol: endPos.col,
                        signature: sigText,
                        docstring: getJSDocComment(node, sf),
                        exported: isPublicMember(node),
                        complexity: computeCyclomaticComplexity(node),
                        labels: ['Method'],
                        properties: { className: enclosing.name },
                    });
                    addEdge({
                        srcId: enclosing.id,
                        dstId: methodId,
                        kind: 'CONTAINS',
                        filePath: relPath,
                        line: startPos.line,
                        col: startPos.col,
                        weight: 1,
                        properties: {},
                    });
                    symbolStack.push({ id: methodId, kind: 'Method', name: `${enclosing.name}.${methodName}` });
                    ts.forEachChild(node, visitNode);
                    symbolStack.pop();
                    return;
                }
                if ((ts.isPropertyDeclaration(node) ||
                    ts.isPropertySignature(node) ||
                    ts.isPropertyAssignment(node)) &&
                    node.name &&
                    ts.isIdentifier(node.name)) {
                    const propId = declToScipId.get(node);
                    if (propId) {
                        const propName = node.name.text;
                        const enclosing = currentEnclosing();
                        const sigText = node.getText(sf).replace(/\s+/g, ' ').trim().slice(0, 200);
                        addNode({
                            id: propId,
                            kind: 'Property',
                            name: propName,
                            qualifiedName: `${pkg.name}/${enclosing.name}.${propName}`,
                            packageName: pkg.name,
                            filePath: relPath,
                            language,
                            startLine: startPos.line,
                            startCol: startPos.col,
                            endLine: endPos.line,
                            endCol: endPos.col,
                            signature: sigText,
                            docstring: getJSDocComment(node, sf),
                            exported: isPublicMember(node),
                            complexity: 1,
                            labels: ['Property'],
                            properties: { container: enclosing.name, containerKind: enclosing.kind },
                        });
                        addEdge({
                            srcId: enclosing.id,
                            dstId: propId,
                            kind: 'CONTAINS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: {},
                        });
                    }
                }
                if (ts.isInterfaceDeclaration(node) && node.name) {
                    const ifaceName = node.name.text;
                    const ifaceId = declToScipId.get(node) ?? makeSymbolScipId(pkg, relPath, `${ifaceName}#`);
                    const exported = hasExportModifier(node);
                    addNode({
                        id: ifaceId,
                        kind: 'Interface',
                        name: ifaceName,
                        qualifiedName: `${pkg.name}/${ifaceName}`,
                        packageName: pkg.name,
                        filePath: relPath,
                        language,
                        startLine: startPos.line,
                        startCol: startPos.col,
                        endLine: endPos.line,
                        endCol: endPos.col,
                        signature: `interface ${ifaceName}`,
                        docstring: getJSDocComment(node, sf),
                        exported,
                        complexity: 1,
                        labels: ['Interface'],
                        properties: {},
                    });
                    addEdge({
                        srcId: currentEnclosing().id,
                        dstId: ifaceId,
                        kind: 'CONTAINS',
                        filePath: relPath,
                        line: startPos.line,
                        col: startPos.col,
                        weight: 1,
                        properties: {},
                    });
                    if (exported) {
                        addEdge({
                            srcId: fileNodeId,
                            dstId: ifaceId,
                            kind: 'EXPORTS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: {},
                        });
                    }
                    symbolStack.push({ id: ifaceId, kind: 'Interface', name: ifaceName });
                    ts.forEachChild(node, visitNode);
                    symbolStack.pop();
                    return;
                }
                if (ts.isTypeAliasDeclaration(node) && node.name) {
                    const typeName = node.name.text;
                    const typeId = declToScipId.get(node) ?? makeSymbolScipId(pkg, relPath, `${typeName}#`);
                    const exported = hasExportModifier(node);
                    const sigText = node.getText(sf).replace(/\s+/g, ' ').trim().slice(0, 240);
                    addNode({
                        id: typeId,
                        kind: 'TypeAlias',
                        name: typeName,
                        qualifiedName: `${pkg.name}/${typeName}`,
                        packageName: pkg.name,
                        filePath: relPath,
                        language,
                        startLine: startPos.line,
                        startCol: startPos.col,
                        endLine: endPos.line,
                        endCol: endPos.col,
                        signature: sigText,
                        docstring: getJSDocComment(node, sf),
                        exported,
                        complexity: 1,
                        labels: ['TypeAlias'],
                        properties: {},
                    });
                    addEdge({
                        srcId: currentEnclosing().id,
                        dstId: typeId,
                        kind: 'CONTAINS',
                        filePath: relPath,
                        line: startPos.line,
                        col: startPos.col,
                        weight: 1,
                        properties: {},
                    });
                    if (exported) {
                        addEdge({
                            srcId: fileNodeId,
                            dstId: typeId,
                            kind: 'EXPORTS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: {},
                        });
                    }
                    symbolStack.push({ id: typeId, kind: 'TypeAlias', name: typeName });
                    ts.forEachChild(node, visitNode);
                    symbolStack.pop();
                    return;
                }
                if (ts.isVariableStatement(node)) {
                    const exported = hasExportModifier(node);
                    const doc = getJSDocComment(node, sf);
                    for (const decl of node.declarationList.declarations) {
                        if (ts.isIdentifier(decl.name)) {
                            const varName = decl.name.text;
                            const initText = decl.initializer ? decl.initializer.getText(sf) : '';
                            const isZod = isZodInitializerText(initText, varName);
                            const isFunc = decl.initializer &&
                                (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
                            const enclosing = currentEnclosing();
                            // Only index top-level variables, exported constants, Zod schemas, or function variables
                            if (exported || isZod || isFunc || enclosing.kind === 'File') {
                                const containerPrefix = enclosing.kind !== 'File' ? `${enclosing.name}#` : '';
                                const varId = declToScipId.get(decl) ??
                                    makeSymbolScipId(pkg, relPath, isFunc ? `${containerPrefix}${varName}().` : `${containerPrefix}${varName}.`);
                                const nodeKind = isZod
                                    ? 'ZodSchema'
                                    : isFunc
                                        ? 'Function'
                                        : 'Variable';
                                const labels = isZod
                                    ? ['ZodSchema', 'Variable', 'ProtocolContract']
                                    : isFunc
                                        ? ['Function', 'ArrowFunction', 'Variable']
                                        : [nodeKind];
                                const dStart = posToLineCol(decl.getStart(sf));
                                const dEnd = posToLineCol(decl.getEnd());
                                const qualName = enclosing.kind !== 'File'
                                    ? `${pkg.name}/${enclosing.name}.${varName}`
                                    : `${pkg.name}/${varName}`;
                                addNode({
                                    id: varId,
                                    kind: nodeKind,
                                    name: varName,
                                    qualifiedName: qualName,
                                    packageName: pkg.name,
                                    filePath: relPath,
                                    language,
                                    startLine: dStart.line,
                                    startCol: dStart.col,
                                    endLine: dEnd.line,
                                    endCol: dEnd.col,
                                    signature: `${exported ? 'export ' : ''}const ${varName} = ${initText
                                        .replace(/\s+/g, ' ')
                                        .slice(0, 180)}`,
                                    docstring: doc,
                                    exported,
                                    complexity: decl.initializer ? computeCyclomaticComplexity(decl.initializer) : 1,
                                    labels,
                                    properties: isZod ? { zodSchema: true } : {},
                                });
                                addEdge({
                                    srcId: enclosing.id,
                                    dstId: varId,
                                    kind: 'CONTAINS',
                                    filePath: relPath,
                                    line: dStart.line,
                                    col: dStart.col,
                                    weight: 1,
                                    properties: {},
                                });
                                if (exported) {
                                    addEdge({
                                        srcId: fileNodeId,
                                        dstId: varId,
                                        kind: 'EXPORTS',
                                        filePath: relPath,
                                        line: dStart.line,
                                        col: dStart.col,
                                        weight: 1,
                                        properties: {},
                                    });
                                }
                                if (decl.initializer) {
                                    symbolStack.push({ id: varId, kind: nodeKind, name: varName });
                                    visitNode(decl.initializer);
                                    symbolStack.pop();
                                }
                            }
                            else if (decl.initializer) {
                                visitNode(decl.initializer);
                            }
                        }
                        else {
                            visitNode(decl.name);
                            if (decl.initializer) {
                                visitNode(decl.initializer);
                            }
                        }
                    }
                    return;
                }
                // 3. Vitest TestSuite / TestCase blocks: describe(...), it(...), test(...)
                if (ts.isCallExpression(node) && isTestFile) {
                    const exprText = node.expression.getText(sf);
                    const isSuite = exprText === 'describe' ||
                        exprText.startsWith('describe.') ||
                        exprText === 'suite';
                    const isTest = exprText === 'it' ||
                        exprText.startsWith('it.') ||
                        exprText === 'test' ||
                        exprText.startsWith('test.');
                    if ((isSuite || isTest) && node.arguments.length >= 2) {
                        const firstArg = node.arguments[0];
                        const testTitle = ts.isStringLiteralLike(firstArg)
                            ? firstArg.text
                            : firstArg.getText(sf).slice(0, 120);
                        const testKind = isSuite ? 'TestSuite' : 'TestCase';
                        const slug = testTitle.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80);
                        const testId = makeSymbolScipId(pkg, relPath, `${testKind}:${slug}:${startPos.line}#`);
                        addNode({
                            id: testId,
                            kind: testKind,
                            name: testTitle,
                            qualifiedName: `${relPath}::${testTitle}`,
                            packageName: pkg.name,
                            filePath: relPath,
                            language,
                            startLine: startPos.line,
                            startCol: startPos.col,
                            endLine: endPos.line,
                            endCol: endPos.col,
                            signature: `${exprText}('${testTitle}')`,
                            docstring: `Vitest ${testKind} in ${relPath}`,
                            exported: false,
                            complexity: computeCyclomaticComplexity(node),
                            labels: [testKind, 'Vitest'],
                            properties: { title: testTitle },
                        });
                        addEdge({
                            srcId: currentEnclosing().id,
                            dstId: testId,
                            kind: 'CONTAINS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: {},
                        });
                        for (const impFileId of importedFileScipIds) {
                            addEdge({
                                srcId: testId,
                                dstId: impFileId,
                                kind: 'TESTS_FILE',
                                filePath: relPath,
                                line: startPos.line,
                                col: startPos.col,
                                weight: 1,
                                properties: {},
                            });
                        }
                        symbolStack.push({ id: testId, kind: testKind, name: testTitle });
                        ts.forEachChild(node, visitNode);
                        symbolStack.pop();
                        return;
                    }
                }
                // 4. Call expressions: CALLS, VALIDATES_SCHEMA, HANDLES_ROUTE, CONNECTS_ENDPOINT, TESTS_SYMBOL
                if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                    const enclosing = currentEnclosing();
                    const testCtx = currentTestContext();
                    // 4a. Detect Fastify route registration: app.get('/api/...', ...) or fastify.post(...)
                    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
                        const objText = node.expression.expression.getText(sf);
                        const propName = node.expression.name.text;
                        const httpMethods = new Set(['get', 'post', 'put', 'delete', 'patch', 'all']);
                        if ((objText === 'app' || objText === 'fastify' || objText === 'server') &&
                            httpMethods.has(propName) &&
                            node.arguments.length >= 1) {
                            const routeArg = node.arguments[0];
                            if (ts.isStringLiteralLike(routeArg)) {
                                const routePath = routeArg.text;
                                const methodUpper = propName.toUpperCase();
                                const routeId = `scip-endpoint http ${pkg.name} ${pkg.version} ${methodUpper}:${routePath}#`;
                                addNode({
                                    id: routeId,
                                    kind: 'RouteEndpoint',
                                    name: `${methodUpper} ${routePath}`,
                                    qualifiedName: `${pkg.name} ${methodUpper} ${routePath}`,
                                    packageName: pkg.name,
                                    filePath: relPath,
                                    language,
                                    startLine: startPos.line,
                                    startCol: startPos.col,
                                    endLine: endPos.line,
                                    endCol: endPos.col,
                                    signature: `${objText}.${propName}('${routePath}', handler)`,
                                    docstring: `Fastify HTTP ${methodUpper} endpoint ${routePath} in ${pkg.name}`,
                                    exported: true,
                                    complexity: computeCyclomaticComplexity(node),
                                    labels: ['RouteEndpoint', 'HttpEndpoint'],
                                    properties: { method: methodUpper, path: routePath },
                                });
                                addEdge({
                                    srcId: enclosing.id,
                                    dstId: routeId,
                                    kind: 'HANDLES_ROUTE',
                                    filePath: relPath,
                                    line: startPos.line,
                                    col: startPos.col,
                                    weight: 1,
                                    properties: { method: methodUpper, path: routePath },
                                });
                            }
                        }
                        // 4b. Detect Zod schema validation: SomeSchema.parse(...) or SomeSchema.safeParse(...)
                        if (propName === 'parse' || propName === 'safeParse' || propName === 'parseAsync') {
                            const targetSym = checker.getSymbolAtLocation(node.expression.expression);
                            const targetScip = resolveTargetDeclarationScip(targetSym);
                            if (targetScip) {
                                addEdge({
                                    srcId: enclosing.id,
                                    dstId: targetScip,
                                    kind: 'VALIDATES_SCHEMA',
                                    filePath: relPath,
                                    line: startPos.line,
                                    col: startPos.col,
                                    weight: 1,
                                    properties: { validatorMethod: propName },
                                });
                                if (testCtx) {
                                    addEdge({
                                        srcId: testCtx.id,
                                        dstId: targetScip,
                                        kind: 'TESTS_SYMBOL',
                                        filePath: relPath,
                                        line: startPos.line,
                                        col: startPos.col,
                                        weight: 1,
                                        properties: {},
                                    });
                                }
                            }
                        }
                    }
                    // 4c. Detect client fetch('/api/...') or WebSocket('/ws') connections
                    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
                        const firstArg = node.arguments[0];
                        if (firstArg) {
                            const rawArgText = firstArg.getText(sf).replace(/\$\{[^}]+\}/g, '{param}');
                            const routeMatch = rawArgText.match(/\/(api\/[a-zA-Z0-9/_{}-]+|internal\/[a-zA-Z0-9/_{}-]+|v1\/[a-zA-Z0-9/_{}-]+|healthz|readyz)/);
                            if (routeMatch) {
                                const routePath = `/${routeMatch[1]}`;
                                const callText = node.getText(sf);
                                const methodGuess = callText.includes("'DELETE'") || callText.includes('"DELETE"')
                                    ? 'DELETE'
                                    : callText.includes("'PUT'") || callText.includes('"PUT"')
                                        ? 'PUT'
                                        : callText.includes("'POST'") || callText.includes('"POST"')
                                            ? 'POST'
                                            : 'GET';
                                const universalRouteId = `scip-endpoint http ${methodGuess}:${routePath}#`;
                                if (!nodesMap.has(universalRouteId)) {
                                    addNode({
                                        id: universalRouteId,
                                        kind: 'RouteEndpoint',
                                        name: `${methodGuess} ${routePath}`,
                                        qualifiedName: `${methodGuess} ${routePath}`,
                                        packageName: pkg.name,
                                        filePath: relPath,
                                        language,
                                        startLine: startPos.line,
                                        startCol: startPos.col,
                                        endLine: endPos.line,
                                        endCol: endPos.col,
                                        signature: `fetch('${routePath}', { method: '${methodGuess}' })`,
                                        docstring: `HTTP ${methodGuess} route ${routePath}`,
                                        exported: true,
                                        complexity: 1,
                                        labels: ['RouteEndpoint', 'HttpEndpoint'],
                                        properties: { method: methodGuess, path: routePath },
                                    });
                                }
                                addEdge({
                                    srcId: enclosing.id,
                                    dstId: universalRouteId,
                                    kind: 'CALLS_ROUTE',
                                    filePath: relPath,
                                    line: startPos.line,
                                    col: startPos.col,
                                    weight: 1,
                                    properties: { method: methodGuess, path: routePath },
                                });
                                const hasLobbyPkg = pkgs.some((p) => p.name === '@warehouse/lobby');
                                if (hasLobbyPkg) {
                                    const lobbyEndpointId = `scip-endpoint http @warehouse/lobby 0.1.0 ${methodGuess}:${routePath}#`;
                                    addEdge({
                                        srcId: enclosing.id,
                                        dstId: lobbyEndpointId,
                                        kind: 'CONNECTS_ENDPOINT',
                                        filePath: relPath,
                                        line: startPos.line,
                                        col: startPos.col,
                                        weight: 1,
                                        properties: { path: routePath },
                                    });
                                }
                            }
                        }
                    }
                    // 4c-2. Detect WebMCP navigator.modelContext.registerTool(...)
                    if (ts.isCallExpression(node) &&
                        ts.isPropertyAccessExpression(node.expression) &&
                        node.expression.name.text === 'registerTool' &&
                        node.expression.expression.getText(sf).includes('modelContext')) {
                        const firstArg = node.arguments[0];
                        let toolName = 'webmcp_tool';
                        if (firstArg) {
                            if (ts.isStringLiteralLike(firstArg)) {
                                toolName = firstArg.text;
                            }
                            else if (ts.isObjectLiteralExpression(firstArg)) {
                                for (const prop of firstArg.properties) {
                                    if (ts.isPropertyAssignment(prop) &&
                                        prop.name.getText(sf) === 'name' &&
                                        ts.isStringLiteralLike(prop.initializer)) {
                                        toolName = prop.initializer.text;
                                    }
                                }
                            }
                        }
                        const toolNodeId = `scip-endpoint webmcp ${pkg.name} ${pkg.version} ${toolName}#`;
                        addNode({
                            id: toolNodeId,
                            kind: 'RouteEndpoint',
                            name: toolName,
                            qualifiedName: `webmcp/${toolName}`,
                            packageName: pkg.name,
                            filePath: relPath,
                            language,
                            startLine: startPos.line,
                            startCol: startPos.col,
                            endLine: endPos.line,
                            endCol: endPos.col,
                            signature: `navigator.modelContext.registerTool(${toolName})`,
                            docstring: `WebMCP browser tool ${toolName} in ${relPath}`,
                            exported: true,
                            complexity: 1,
                            labels: ['RouteEndpoint', 'WebMcpTool'],
                            properties: { toolName },
                        });
                        addEdge({
                            srcId: enclosing.id,
                            dstId: toolNodeId,
                            kind: 'HANDLES_ROUTE',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: { toolName },
                        });
                    }
                    // 4d. Resolve general call target symbol
                    const callSym = checker.getSymbolAtLocation(node.expression);
                    const targetScip = resolveTargetDeclarationScip(callSym);
                    if (targetScip) {
                        addEdge({
                            srcId: enclosing.id,
                            dstId: targetScip,
                            kind: 'CALLS',
                            filePath: relPath,
                            line: startPos.line,
                            col: startPos.col,
                            weight: 1,
                            properties: {},
                        });
                        if (testCtx) {
                            addEdge({
                                srcId: testCtx.id,
                                dstId: targetScip,
                                kind: 'TESTS_SYMBOL',
                                filePath: relPath,
                                line: startPos.line,
                                col: startPos.col,
                                weight: 1,
                                properties: {},
                            });
                        }
                    }
                }
                const mutatingMethods = new Set([
                    'push',
                    'pop',
                    'shift',
                    'unshift',
                    'splice',
                    'sort',
                    'reverse',
                    'set',
                    'add',
                    'delete',
                    'clear',
                ]);
                const isWriteExpr = (expr) => {
                    const parent = expr.parent;
                    if (!parent)
                        return false;
                    if (ts.isBinaryExpression(parent) &&
                        parent.left === expr &&
                        parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
                        parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
                        return true;
                    }
                    if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
                        (parent.operator === ts.SyntaxKind.PlusPlusToken ||
                            parent.operator === ts.SyntaxKind.MinusMinusToken)) {
                        return true;
                    }
                    if (ts.isDeleteExpression(parent) && parent.expression === expr) {
                        return true;
                    }
                    if (ts.isPropertyAccessExpression(parent) &&
                        parent.expression === expr &&
                        ts.isIdentifier(parent.name) &&
                        mutatingMethods.has(parent.name.text) &&
                        parent.parent &&
                        ts.isCallExpression(parent.parent) &&
                        parent.parent.expression === parent) {
                        return true;
                    }
                    return false;
                };
                // 4b. Property read/write tracking (e.g., v.runEndsAt = ..., state.depletedRunVid = ...)
                if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
                    const propSym = checker.getSymbolAtLocation(node.name);
                    const targetScip = resolveTargetDeclarationScip(propSym, node.name.text, relPath);
                    if (targetScip) {
                        const enclosing = currentEnclosing();
                        const testCtx = currentTestContext();
                        if (targetScip !== enclosing.id) {
                            const edgeKind = isWriteExpr(node) ? 'WRITES_PROPERTY' : 'READS_PROPERTY';
                            addEdge({
                                srcId: enclosing.id,
                                dstId: targetScip,
                                kind: edgeKind,
                                filePath: relPath,
                                line: startPos.line,
                                col: startPos.col,
                                weight: edgeKind === 'WRITES_PROPERTY' ? 1 : 0.75,
                                properties: { property: node.name.text },
                            });
                            if (testCtx && !targetScip.includes('.test.')) {
                                addEdge({
                                    srcId: testCtx.id,
                                    dstId: targetScip,
                                    kind: 'TESTS_SYMBOL',
                                    filePath: relPath,
                                    line: startPos.line,
                                    col: startPos.col,
                                    weight: 1,
                                    properties: {},
                                });
                            }
                        }
                    }
                }
                // 4c. Object literal property writes ({ takes: [...], comments: [...] }) and destructuring reads (const { takes } = state)
                if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
                    ts.isIdentifier(node.name) &&
                    !declToScipId.has(node)) {
                    const enclosing = currentEnclosing();
                    if (enclosing.kind !== 'File' && enclosing.kind !== 'ZodSchema') {
                        const propName = node.name.text;
                        const knownProps = propertyScipByName.get(propName);
                        if (knownProps && knownProps.length > 0) {
                            const propSym = checker.getSymbolAtLocation(node.name);
                            const targetScip = resolveTargetDeclarationScip(propSym, propName, relPath);
                            if (targetScip && knownProps.includes(targetScip) && targetScip !== enclosing.id) {
                                addEdge({
                                    srcId: enclosing.id,
                                    dstId: targetScip,
                                    kind: 'WRITES_PROPERTY',
                                    filePath: relPath,
                                    line: startPos.line,
                                    col: startPos.col,
                                    weight: 0.9,
                                    properties: { property: propName, via: 'object_literal' },
                                });
                            }
                        }
                    }
                }
                if (ts.isBindingElement(node)) {
                    const enclosing = currentEnclosing();
                    if (enclosing.kind !== 'File') {
                        const propIdent = node.propertyName && ts.isIdentifier(node.propertyName)
                            ? node.propertyName
                            : ts.isIdentifier(node.name)
                                ? node.name
                                : null;
                        if (propIdent) {
                            const propName = propIdent.text;
                            const knownProps = propertyScipByName.get(propName);
                            if (knownProps && knownProps.length > 0) {
                                const propSym = checker.getSymbolAtLocation(propIdent);
                                const targetScip = resolveTargetDeclarationScip(propSym, propName, relPath);
                                if (targetScip && knownProps.includes(targetScip) && targetScip !== enclosing.id) {
                                    addEdge({
                                        srcId: enclosing.id,
                                        dstId: targetScip,
                                        kind: 'READS_PROPERTY',
                                        filePath: relPath,
                                        line: startPos.line,
                                        col: startPos.col,
                                        weight: 0.75,
                                        properties: { property: propName, via: 'destructuring' },
                                    });
                                }
                            }
                        }
                    }
                }
                // 5. Identifier references (to catch schema references, constants, types, and test references)
                if (ts.isIdentifier(node) &&
                    !(node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
                    const sym = checker.getSymbolAtLocation(node);
                    const targetScip = resolveTargetDeclarationScip(sym);
                    if (targetScip) {
                        const enclosing = currentEnclosing();
                        const testCtx = currentTestContext();
                        if (targetScip !== enclosing.id) {
                            const edgeKind = isWriteExpr(node) ? 'WRITES_PROPERTY' : 'REFERENCES';
                            addEdge({
                                srcId: enclosing.id,
                                dstId: targetScip,
                                kind: edgeKind,
                                filePath: relPath,
                                line: startPos.line,
                                col: startPos.col,
                                weight: edgeKind === 'WRITES_PROPERTY' ? 1 : 0.5,
                                properties: {},
                            });
                            if (testCtx && !targetScip.includes('.test.ts')) {
                                addEdge({
                                    srcId: testCtx.id,
                                    dstId: targetScip,
                                    kind: 'TESTS_SYMBOL',
                                    filePath: relPath,
                                    line: startPos.line,
                                    col: startPos.col,
                                    weight: 1,
                                    properties: {},
                                });
                            }
                        }
                    }
                }
                ts.forEachChild(node, visitNode);
            };
            ts.forEachChild(sf, visitNode);
            // Collect compiler diagnostics for this file
            const syntactics = program.getSyntacticDiagnostics(sf);
            for (const diag of syntactics) {
                const lc = diag.start !== undefined ? posToLineCol(diag.start) : { line: 1, col: 1 };
                diagnosticsBatch.push({
                    filePath: relPath,
                    enclosingSymbolId: fileNodeId,
                    compiler: 'typescript',
                    severity: diag.category === ts.DiagnosticCategory.Error
                        ? 'error'
                        : diag.category === ts.DiagnosticCategory.Warning
                            ? 'warning'
                            : 'info',
                    code: `TS${diag.code}`,
                    message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
                    line: lc.line,
                    col: lc.col,
                });
            }
        }
        return {
            compiler: this.name,
            files: filesBatch,
            nodes: [...nodesMap.values()],
            edges: [...edgesMap.values()],
            diagnostics: diagnosticsBatch,
        };
    }
}
//# sourceMappingURL=ts-adapter.js.map