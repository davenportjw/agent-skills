import type { AstGraphDatabase } from './db.js';
import type { BlastRadiusResult, SymbolNeighborhood } from './types.js';
export declare const INTENT_OVERLAY_DIR = ".intent-graph";
export declare const INTENT_OVERLAY_FILENAME = "overlay.json";
export declare const INTENT_OVERLAY_REL_PATH = ".intent-graph/overlay.json";
export declare const FEATURES_MD_REL_PATH = "docs/FEATURES.md";
export declare const FEATURES_SPECS_DIR_REL_PATH = "docs/features";
export declare const SHIPPED_FEATURES_START = "<!-- ast-graph:shipped-features:start -->";
export declare const SHIPPED_FEATURES_END = "<!-- ast-graph:shipped-features:end -->";
export declare const PLANNED_FEATURES_START = "<!-- speculative-dev:planned-features:start -->";
export declare const PLANNED_FEATURES_END = "<!-- speculative-dev:planned-features:end -->";
export type IntentRuleStatus = 'active' | 'superseded';
export interface IntentRuleRecord {
    id: string;
    title: string;
    how?: string;
    detail: string;
    status: IntentRuleStatus;
    updatedAt: string;
    supersedes?: string;
    supersededBy?: string;
    symbols?: string[];
    files?: string[];
    tests?: string[];
    sessions?: string[];
}
export interface UserFeatureRecord {
    id: string;
    name: string;
    summary: string;
    updatedAt: string;
    rules: IntentRuleRecord[];
}
export interface CapturedSessionRecord {
    sessionId: string;
    title: string;
    date: string;
    how?: string;
    promptSummary: string;
    features: string[];
    rules?: string[];
    filesTouched?: string[];
}
export interface IntentOverlayDocument {
    schemaVersion: '1.0';
    product?: string;
    features: UserFeatureRecord[];
    sessions?: CapturedSessionRecord[];
}
export interface MatchedIntentRule {
    featureId: string;
    featureName: string;
    featureUpdatedAt: string;
    ruleId: string;
    title: string;
    how?: string;
    detail: string;
    status: IntentRuleStatus;
    updatedAt: string;
    supersedes?: string;
    supersededBy?: string;
    matchedBy: string;
    tests: string[];
    sessions: string[];
}
export interface IntentGuardrailsMatch {
    overlayPath: string;
    features: Array<{
        id: string;
        name: string;
        updatedAt: string;
    }>;
    activeRules: MatchedIntentRule[];
    supersededRules: MatchedIntentRule[];
}
export interface FeatureReportItem {
    id: string;
    name: string;
    summary: string;
    updatedAt: string;
    activeRuleCount: number;
    supersededRuleCount: number;
    resolvedSymbolCount: number;
    declaredSymbolCount: number;
    coveringTests: string[];
    rules: Array<{
        id: string;
        title: string;
        status: IntentRuleStatus;
        updatedAt: string;
        supersedes?: string;
        symbols: string[];
        files: string[];
        tests: string[];
    }>;
}
export interface FeaturesReportResult {
    workspaceRoot: string;
    overlayPath: string;
    hasOverlay: boolean;
    product?: string;
    featureCount: number;
    activeRuleCount: number;
    supersededRuleCount: number;
    features: FeatureReportItem[];
}
export interface OrphanedAnchorIssue {
    featureId: string;
    featureName: string;
    ruleId: string;
    ruleTitle: string;
    anchorKind: 'symbol' | 'file' | 'test';
    anchor: string;
}
export interface UnprotectedRuleIssue {
    featureId: string;
    featureName: string;
    ruleId: string;
    ruleTitle: string;
    updatedAt: string;
}
export interface StaleRuleIssue {
    featureId: string;
    featureName: string;
    ruleId: string;
    ruleTitle: string;
    ruleUpdatedAt: string;
    filePath: string;
    fileModifiedAt: string;
    lagHours: number;
}
export interface DriftReportResult {
    workspaceRoot: string;
    overlayPath: string;
    hasOverlay: boolean;
    checkedRuleCount: number;
    orphanedAnchors: OrphanedAnchorIssue[];
    unprotectedRules: UnprotectedRuleIssue[];
    staleRules: StaleRuleIssue[];
    clean: boolean;
}
export interface CapturedTranscriptCandidate {
    sessionId: string;
    firstTs: string;
    lastTs: string;
    date: string;
    promptCount: number;
    firstPrompt: string;
    provenance: 'file_write' | 'workspace_root';
    filesTouched: string[];
    matchedFeatures: string[];
    topSymbols: string[];
}
export interface CaptureSessionsResult {
    workspaceRoot: string;
    brainDir: string;
    scannedCount: number;
    filteredNoiseCount: number;
    sessions: CapturedTranscriptCandidate[];
}
export declare function getIntentOverlayPath(workspaceRoot: string): string;
/**
 * Load `<repo>/.intent-graph/overlay.json` if present.
 * Returns null if the file does not exist.
 * When `strict` is false (default for blast/symbol enrichment), invalid JSON is ignored safely.
 */
export declare function loadIntentOverlay(workspaceRoot: string, options?: {
    strict?: boolean;
}): IntentOverlayDocument | null;
interface CandidateSymbolRef {
    name?: string;
    qualifiedName?: string;
    filePath?: string;
}
export declare function matchIntentGuardrails(workspaceRoot: string, candidates: CandidateSymbolRef[], extraFiles?: string[]): IntentGuardrailsMatch | null;
export declare function attachIntentGuardrailsToBlast(workspaceRoot: string, result: BlastRadiusResult): BlastRadiusResult & {
    intentGuardrails?: IntentGuardrailsMatch;
};
export declare function attachIntentGuardrailsToSymbol(workspaceRoot: string, result: SymbolNeighborhood): SymbolNeighborhood & {
    intentGuardrails?: IntentGuardrailsMatch;
};
export declare function buildFeaturesReport(workspaceRoot: string, db: AstGraphDatabase): FeaturesReportResult;
export declare function buildDriftReport(workspaceRoot: string, db: AstGraphDatabase, options?: {
    staleThresholdHours?: number;
}): DriftReportResult;
/**
 * Passively scan Antigravity transcripts for sessions that genuinely belong to `workspaceRoot`.
 * Requires strict workspace/file-write provenance (never substring matching) so global hooks
 * injected into unrelated sessions are excluded automatically.
 */
export declare function captureAntigravitySessions(workspaceRoot: string, db: AstGraphDatabase, options?: {
    brainDir?: string;
    limit?: number;
    writesOnly?: boolean;
}): CaptureSessionsResult;
export declare function formatIntentGuardrailsLines(guardrails: IntentGuardrailsMatch | undefined): string[];
export interface IntentGraphVersionEntry {
    id: string;
    version: number;
    title: string;
    date: string;
    detail: string;
    how?: string;
}
export interface IntentGraphNode {
    id: string;
    col: 0 | 1 | 2 | 3;
    kind: 'intent' | 'feature' | 'spec' | 'ast';
    badge: string;
    status?: IntentRuleStatus;
    version?: number;
    priorVersions?: IntentGraphVersionEntry[];
    date: string;
    timestampMs: number;
    freshness: number;
    title: string;
    sub: string;
    detail: string;
    sessionRef?: string;
}
export interface IntentGraphEdge {
    s: string;
    t: string;
    type: 'motivated' | 'specifies' | 'supersedes' | 'implemented_by' | 'calls';
    label: string;
    story: string;
}
export interface IntentGraphPayload {
    product: string;
    workspaceName: string;
    overlayPath: string;
    generatedAt: string;
    minDateLabel: string;
    maxDateLabel: string;
    stats: {
        sessions: number;
        features: number;
        activeRules: number;
        supersededRules: number;
        codeNodes: number;
        astTotalNodes: number;
    };
    nodes: IntentGraphNode[];
    edges: IntentGraphEdge[];
}
/**
 * Build a live, zero-mock Intent -> User Feature -> Rule -> Code graph payload directly
 * from `<repo>/.intent-graph/overlay.json` and `<repo>/.ast-graph/ast.db`.
 */
export declare function buildIntentGraphPayload(workspaceRoot: string, db: AstGraphDatabase): IntentGraphPayload;
export interface SyncFeaturesMarkdownOptions {
    outRelPath?: string;
    checkOnly?: boolean;
}
export interface SyncFeaturesMarkdownResult {
    workspaceRoot: string;
    outPath: string;
    relPath: string;
    hasOverlay: boolean;
    overlayFeatureCount: number;
    shippedSpecCount: number;
    changed: boolean;
    written: boolean;
    checkOnly: boolean;
    upToDate: boolean;
}
/**
 * Syncs shipped product features from `.intent-graph/overlay.json` (and shipped
 * `docs/features/*.md` specs) into the managed `ast-graph:shipped-features` section
 * of `<workspace>/docs/FEATURES.md`, preserving hand-written prose and `speculative-dev`'s
 * planned-features block untouched.
 */
export declare function syncFeaturesMarkdown(workspaceRoot: string, db: AstGraphDatabase, options?: SyncFeaturesMarkdownOptions): SyncFeaturesMarkdownResult;
export {};
//# sourceMappingURL=intent-overlay.d.ts.map