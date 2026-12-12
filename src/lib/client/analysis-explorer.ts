import type { ClientApiResult } from "./repositories";

export type AnalysisRunStatus = "queued" | "running" | "succeeded" | "partial" | "failed";
export interface AnalysisCoverage {
  complete: boolean;
  reasons: string[];
  reasonsTruncated: boolean;
  totalFiles: number;
  analyzedFiles: number;
  skippedFiles: number;
  processedReferences: number;
}
export interface AnalysisRun {
  id: string;
  snapshotId: string;
  pipelineVersion: string;
  parserVersion: string;
  status: AnalysisRunStatus;
  attemptCount: number;
  filesTotal: number;
  filesProcessed: number;
  progressPercent: number | null;
  filesAnalyzed: number;
  filesSkipped: number;
  symbolsTotal: number;
  referencesTotal: number;
  coverageComplete: boolean;
  coverage: AnalysisCoverage | null;
  failure: { code: string; message: string } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface AnalysisStatus {
  repositoryId: string;
  snapshot: { id: string; commitSha: string | null; finishedAt: string };
  recommendedPublishedRunId: string | null;
  state: AnalysisRunStatus | "not_started";
  currentRun: AnalysisRun | null;
  runs: AnalysisRun[];
  runCount: number;
  runsTruncated: boolean;
}
export interface AnalysisSymbol {
  id: string;
  file: { id: string; path: string };
  name: string;
  kind: string;
  parent: { name: string; kind: string } | null;
  export: { declarationModifier: boolean; default: boolean; exportedNames: string[] };
  range: SourceRange;
}
export interface SourceRange {
  start: { offset: number; line: number; column: number };
  end: { offset: number; line: number; column: number };
}
export interface AnalysisPage<T> { items: T[]; nextCursor: string | null }
export interface DependencyReference {
  id: string;
  source: { fileId: string; path: string };
  target: { fileId: string; path: string } | null;
  kind: string;
  specifier: string | null;
  specifierTruncated: boolean;
  resolutionStatus: "internal" | "external" | "unresolved" | "ambiguous" | "unsupported" | "local";
  resolutionReason: string | null;
  externalKind: string | null;
  typeOnly: boolean;
  bindings: Array<{ kind: string; typeOnly?: boolean; imported?: string; local?: string; exported?: string }>;
  range: SourceRange;
}
export interface DependencyGraph {
  repositoryId: string;
  snapshotId: string;
  analysisRunId: string;
  pipelineVersion: string;
  parserVersion: string;
  status: "succeeded" | "partial";
  coverage: Record<string, unknown>;
  graph: {
    nodes: Array<{ id: string; path: string; outcome: string }>;
    edges: Array<{
      sourceFileId: string;
      targetFileId: string;
      sourcePath: string;
      targetPath: string;
      referenceCount: number;
      typeOnlyReferenceCount: number;
      potentiallyRuntimeReferenceCount: number;
      evidence: Array<{ kind: string; typeOnly: boolean; startOffset: number }>;
    }>;
    cycles: { components: string[][]; basis: string; analysisCoverageComplete: boolean; responseTruncated: boolean; absenceIsMeaningful: boolean };
    truncation: { truncated: boolean; nodesReturned: number; nodesOmitted: number; edgesReturned: number; edgesOmitted: number };
  };
}

const SAFE_ERRORS: Record<string, string> = {
  invalid_request: "The analysis request is invalid.",
  not_found: "Analysis is not available for this snapshot or run.",
  service_unavailable: "Analysis is temporarily unavailable. Please retry.",
};

export async function fetchAnalysisStatus(repositoryId: string, snapshotId: string, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<ClientApiResult<AnalysisStatus>> {
  const query = new URLSearchParams({ snapshotId });
  try {
    const response = await fetcher(`/api/repositories/${encodeURIComponent(repositoryId)}/analysis?${query}`, { signal, cache: "no-store" });
    if (!response.ok) return safeError(response, "Analysis status could not be loaded.");
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !isAnalysisStatus(payload.analysis, repositoryId, snapshotId)) return invalidResponse("Analysis status could not be read.");
    return { ok: true, value: payload.analysis };
  } catch {
    return signal.aborted ? cancelled() : { ok: false, code: "network_error", message: "Analysis status could not be loaded. Check your connection and retry." };
  }
}

export async function fetchSymbolPage(input: { repositoryId: string; snapshotId: string; analysisRunId: string; fileId: string; cursor: string | null; signal: AbortSignal }, fetcher: typeof fetch = fetch): Promise<ClientApiResult<AnalysisPage<AnalysisSymbol>>> {
  const query = new URLSearchParams({ snapshotId: input.snapshotId, analysisRunId: input.analysisRunId, fileId: input.fileId, limit: "20" });
  if (input.cursor) query.set("cursor", input.cursor);
  try {
    const response = await fetcher(`/api/repositories/${encodeURIComponent(input.repositoryId)}/symbols?${query}`, { signal: input.signal, cache: "no-store" });
    if (!response.ok) return safeError(response, "Symbols could not be loaded.");
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !sameUuid(payload.repositoryId, input.repositoryId) || !sameUuid(payload.snapshotId, input.snapshotId) || !sameUuid(payload.analysisRunId, input.analysisRunId) || !Array.isArray(payload.items) || !payload.items.every(isAnalysisSymbol) || !(payload.nextCursor === null || typeof payload.nextCursor === "string")) return invalidResponse("Symbol data could not be read.");
    return { ok: true, value: { items: payload.items, nextCursor: payload.nextCursor } };
  } catch { return input.signal.aborted ? cancelled() : networkError("Symbols could not be loaded."); }
}

export async function fetchDependencyPage(input: { repositoryId: string; snapshotId: string; analysisRunId: string; fileId: string; direction: "incoming" | "outgoing"; cursor: string | null; signal: AbortSignal }, fetcher: typeof fetch = fetch): Promise<ClientApiResult<AnalysisPage<DependencyReference>>> {
  const query = new URLSearchParams({ snapshotId: input.snapshotId, analysisRunId: input.analysisRunId, direction: input.direction, limit: "20" });
  if (input.cursor) query.set("cursor", input.cursor);
  try {
    const response = await fetcher(`/api/repositories/${encodeURIComponent(input.repositoryId)}/files/${encodeURIComponent(input.fileId)}/dependencies?${query}`, { signal: input.signal, cache: "no-store" });
    if (!response.ok) return safeError(response, "File dependencies could not be loaded.");
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !sameUuid(payload.repositoryId, input.repositoryId) || !sameUuid(payload.snapshotId, input.snapshotId) || !sameUuid(payload.analysisRunId, input.analysisRunId) || !sameUuid(payload.fileId, input.fileId) || payload.direction !== input.direction || !Array.isArray(payload.items) || !payload.items.every(isDependencyReference) || !(payload.nextCursor === null || typeof payload.nextCursor === "string")) return invalidResponse("Dependency data could not be read.");
    return { ok: true, value: { items: payload.items, nextCursor: payload.nextCursor } };
  } catch { return input.signal.aborted ? cancelled() : networkError("File dependencies could not be loaded."); }
}

export async function fetchDependencyGraph(input: { repositoryId: string; snapshotId: string; analysisRunId: string; signal: AbortSignal }, fetcher: typeof fetch = fetch): Promise<ClientApiResult<DependencyGraph>> {
  const query = new URLSearchParams({ snapshotId: input.snapshotId, analysisRunId: input.analysisRunId, nodeLimit: "200", edgeLimit: "500" });
  try {
    const response = await fetcher(`/api/repositories/${encodeURIComponent(input.repositoryId)}/dependency-graph?${query}`, { signal: input.signal, cache: "no-store" });
    if (!response.ok) return safeError(response, "The dependency graph could not be loaded.");
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !isRecord(payload.analysis) ||
        !sameUuid(payload.analysis.repositoryId, input.repositoryId) ||
        !sameUuid(payload.analysis.snapshotId, input.snapshotId) ||
        !sameUuid(payload.analysis.analysisRunId, input.analysisRunId) ||
        !isDependencyGraphBody(payload.analysis)) return invalidResponse("Dependency graph data could not be read.");
    return { ok: true, value: payload.analysis as unknown as DependencyGraph };
  } catch { return input.signal.aborted ? cancelled() : networkError("The dependency graph could not be loaded."); }
}

export function selectPublishedRun(status: AnalysisStatus | null, selectedRunId: string | null): AnalysisRun | null {
  if (!status) return null;
  const eligible = status.runs.filter((run) => run.status === "succeeded" || run.status === "partial");
  if (selectedRunId) return eligible.find((run) => sameUuid(run.id, selectedRunId)) ?? null;
  const recommended = status.recommendedPublishedRunId;
  return (recommended ? eligible.find((run) => run.id.toLowerCase() === recommended.toLowerCase()) : null) ?? eligible[0] ?? null;
}

export function isAnalysisActive(status: AnalysisStatus | null): boolean {
  return status?.state === "queued" || status?.state === "running" || status?.state === "not_started";
}

export function formatAnalysisState(state: AnalysisStatus["state"] | "unavailable"): string {
  return ({ queued: "Queued", running: "Running", succeeded: "Succeeded", partial: "Partial", failed: "Failed", not_started: "Not started", unavailable: "Unavailable" })[state];
}

async function safeError(response: Response, fallback: string): Promise<ClientApiResult<never>> {
  try {
    const payload: unknown = await response.json();
    const code = isRecord(payload) && isRecord(payload.error) && typeof payload.error.code === "string" ? payload.error.code : "";
    return { ok: false as const, code: SAFE_ERRORS[code] ? code : "request_failed", message: SAFE_ERRORS[code] ?? fallback };
  } catch { return { ok: false, code: "request_failed", message: fallback }; }
}
function cancelled(): ClientApiResult<never> { return { ok: false, code: "aborted", message: "Request cancelled." }; }
function networkError(message: string): ClientApiResult<never> { return { ok: false, code: "network_error", message: `${message} Check your connection and retry.` }; }
function invalidResponse(message: string): ClientApiResult<never> { return { ok: false, code: "invalid_response", message }; }
function isAnalysisStatus(value: unknown, repositoryId: string, snapshotId: string): value is AnalysisStatus {
  return isRecord(value) && sameUuid(value.repositoryId, repositoryId) && isRecord(value.snapshot) && sameUuid(value.snapshot.id, snapshotId) &&
    (typeof value.snapshot.commitSha === "string" || value.snapshot.commitSha === null) && typeof value.snapshot.finishedAt === "string" &&
    (typeof value.recommendedPublishedRunId === "string" || value.recommendedPublishedRunId === null) &&
    (value.state === "not_started" || isRunStatus(value.state)) && (value.currentRun === null || isAnalysisRun(value.currentRun)) &&
    Array.isArray(value.runs) && value.runs.every(isAnalysisRun) && Number.isSafeInteger(value.runCount) && typeof value.runsTruncated === "boolean";
}
function isAnalysisRun(value: unknown): value is AnalysisRun {
  return isRecord(value) && isUuid(value.id) && isUuid(value.snapshotId) && typeof value.pipelineVersion === "string" && typeof value.parserVersion === "string" &&
    isRunStatus(value.status) && safeInt(value.attemptCount) && safeInt(value.filesTotal) && safeInt(value.filesProcessed) &&
    (value.progressPercent === null || safeInt(value.progressPercent)) && safeInt(value.filesAnalyzed) && safeInt(value.filesSkipped) &&
    safeInt(value.symbolsTotal) && safeInt(value.referencesTotal) && typeof value.coverageComplete === "boolean" &&
    (value.coverage === undefined || value.coverage === null || isCoverage(value.coverage)) &&
    (value.failure === null || (isRecord(value.failure) && typeof value.failure.code === "string" && typeof value.failure.message === "string")) &&
    typeof value.createdAt === "string" && (typeof value.startedAt === "string" || value.startedAt === null) && (typeof value.finishedAt === "string" || value.finishedAt === null);
}
function isCoverage(value: unknown): value is AnalysisCoverage {
  return isRecord(value) && typeof value.complete === "boolean" && Array.isArray(value.reasons) && value.reasons.every((x) => typeof x === "string") &&
    typeof value.reasonsTruncated === "boolean" && safeInt(value.totalFiles) && safeInt(value.analyzedFiles) && safeInt(value.skippedFiles) && safeInt(value.processedReferences);
}
function isAnalysisSymbol(value: unknown): value is AnalysisSymbol {
  return isRecord(value) && isUuid(value.id) && isRecord(value.file) && isUuid(value.file.id) && safeRepoPath(value.file.path) && typeof value.name === "string" &&
    typeof value.kind === "string" && (value.parent === null || (isRecord(value.parent) && typeof value.parent.name === "string" && typeof value.parent.kind === "string")) &&
    isRecord(value.export) && typeof value.export.declarationModifier === "boolean" && typeof value.export.default === "boolean" && Array.isArray(value.export.exportedNames) && value.export.exportedNames.every((x) => typeof x === "string") && isRange(value.range);
}
function isDependencyReference(value: unknown): value is DependencyReference {
  return isRecord(value) && isUuid(value.id) && isRecord(value.source) && isUuid(value.source.fileId) && safeRepoPath(value.source.path) &&
    (value.target === null || (isRecord(value.target) && isUuid(value.target.fileId) && safeRepoPath(value.target.path))) && typeof value.kind === "string" &&
    (typeof value.specifier === "string" || value.specifier === null) && typeof value.specifierTruncated === "boolean" &&
    ["internal", "external", "unresolved", "ambiguous", "unsupported", "local"].includes(String(value.resolutionStatus)) &&
    (typeof value.resolutionReason === "string" || value.resolutionReason === null) && (typeof value.externalKind === "string" || value.externalKind === null) &&
    typeof value.typeOnly === "boolean" && Array.isArray(value.bindings) && value.bindings.every(isBinding) && isRange(value.range);
}
function isBinding(value: unknown): boolean {
  return isRecord(value) && typeof value.kind === "string" &&
    (value.typeOnly === undefined || typeof value.typeOnly === "boolean") &&
    (value.imported === undefined || typeof value.imported === "string") &&
    (value.local === undefined || typeof value.local === "string") &&
    (value.exported === undefined || typeof value.exported === "string");
}
function isDependencyGraphBody(value: unknown): value is DependencyGraph {
  return isRecord(value) && typeof value.pipelineVersion === "string" && typeof value.parserVersion === "string" &&
    (value.status === "succeeded" || value.status === "partial") && isRecord(value.coverage) && isRecord(value.graph) && Array.isArray(value.graph.nodes) && value.graph.nodes.length <= 200 &&
    value.graph.nodes.every((x) => isRecord(x) && isUuid(x.id) && safeRepoPath(x.path) && typeof x.outcome === "string") &&
    Array.isArray(value.graph.edges) && value.graph.edges.length <= 500 && value.graph.edges.every(isGraphEdge) && isRecord(value.graph.cycles) &&
    Array.isArray(value.graph.cycles.components) && value.graph.cycles.components.every((x) => Array.isArray(x) && x.every(safeRepoPath)) &&
    typeof value.graph.cycles.basis === "string" &&
    typeof value.graph.cycles.analysisCoverageComplete === "boolean" && typeof value.graph.cycles.responseTruncated === "boolean" && typeof value.graph.cycles.absenceIsMeaningful === "boolean" &&
    isRecord(value.graph.truncation) && typeof value.graph.truncation.truncated === "boolean" && safeInt(value.graph.truncation.nodesReturned) && safeInt(value.graph.truncation.nodesOmitted) && safeInt(value.graph.truncation.edgesReturned) && safeInt(value.graph.truncation.edgesOmitted);
}
function isGraphEdge(value: unknown): boolean {
  return isRecord(value) && isUuid(value.sourceFileId) && isUuid(value.targetFileId) && safeRepoPath(value.sourcePath) && safeRepoPath(value.targetPath) &&
    safeInt(value.referenceCount) && safeInt(value.typeOnlyReferenceCount) && safeInt(value.potentiallyRuntimeReferenceCount) &&
    Array.isArray(value.evidence) && value.evidence.every((x) => isRecord(x) && typeof x.kind === "string" && typeof x.typeOnly === "boolean" && safeInt(x.startOffset));
}
function isRange(value: unknown): value is SourceRange {
  if (!isRecord(value) || !isPosition(value.start) || !isPosition(value.end)) return false;
  return (value.start as SourceRange["start"]).offset <= (value.end as SourceRange["end"]).offset;
}
function isPosition(value: unknown): boolean { return isRecord(value) && safeInt(value.offset) && safeInt(value.line) && Number(value.line) >= 1 && safeInt(value.column) && Number(value.column) >= 1; }
function isRunStatus(value: unknown): value is AnalysisRunStatus { return value === "queued" || value === "running" || value === "succeeded" || value === "partial" || value === "failed"; }
function safeInt(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function isUuid(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function sameUuid(left: unknown, right: string): left is string { return isUuid(left) && left.toLowerCase() === right.toLowerCase(); }
function safeRepoPath(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 1_024 && !value.startsWith("/") && !value.includes("\\") && !/^[A-Za-z]:/.test(value) && !/[\u0000-\u001f\u007f]/.test(value) && value.split("/").every((part) => part && part !== "." && part !== ".."); }
