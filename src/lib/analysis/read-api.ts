import type { Pool } from "pg";
import { getPool } from "../db/pool";
import { MAX_REPOSITORY_PATH_LENGTH } from "../indexing/file-selection";
import { ANALYSIS_PARSER_VERSION, ANALYSIS_PIPELINE_VERSION } from "./persistence";

const MAX_CURSOR_JSON_BYTES = 6 * MAX_REPOSITORY_PATH_LENGTH // JSON may escape each lone UTF-16 surrogate as six UTF-8 bytes.
  + 3 * 36 // repository, snapshot, and analysis-run UUIDs
  + (36 + ":outgoing".length) // the largest bound filter
  + (10 + 36 + 10) // symbol cursor offset, file UUID, and ordinal
  + 16 // quotes around the eight string values
  + 256; // JSON keys, separators, brackets, version, and conservative envelope allowance
const MAX_ENCODED_CURSOR_LENGTH = Math.ceil(MAX_CURSOR_JSON_BYTES / 3) * 4; // unpadded base64url cannot exceed padded base64 length
export const ANALYSIS_READ_LIMITS = Object.freeze({ defaultPageSize: 20, maxPageSize: 50, maxCursorLength: MAX_ENCODED_CURSOR_LENGTH, maxStatusRuns: 100, defaultGraphNodes: 200, maxGraphNodes: 500, defaultGraphEdges: 500, maxGraphEdges: 2_000, maxGraphSourceRows: 10_001, maxCoverageBytes: 256 * 1024 });
type Queryable = Pick<Pool, "query">;
type ReadResult<T> = { kind: "ok"; value: T } | { kind: "not_found" } | { kind: "database_failure" };
export interface ReadScope { repositoryId: string; snapshotId: string; analysisRunId: string }
export interface ReadCursor { repositoryId: string; snapshotId: string; analysisRunId: string; filter: string; key: string[] }

export function encodeAnalysisCursor(cursor: ReadCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, r: cursor.repositoryId, s: cursor.snapshotId, a: cursor.analysisRunId, f: cursor.filter, k: cursor.key }), "utf8").toString("base64url");
}
export function decodeAnalysisCursor(value: string, expected: Omit<ReadCursor, "key">): ReadCursor | null {
  if (!value || value.length > ANALYSIS_READ_LIMITS.maxCursorLength || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) return null;
    const x: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!record(x) || Object.keys(x).length !== 6 || x.v !== 1 || x.r !== expected.repositoryId || x.s !== expected.snapshotId || x.a !== expected.analysisRunId || x.f !== expected.filter || !Array.isArray(x.k) || x.k.length < 1 || x.k.length > 4 || !x.k.every((v) => typeof v === "string" && v.length <= 1_024)) return null;
    return { ...expected, key: x.k };
  } catch { return null; }
}

export async function getAnalysisStatus(repositoryId: string, snapshotId: string, options: { pool?: Queryable } = {}): Promise<ReadResult<Record<string, unknown>>> {
  try {
    const result = await (options.pool ?? getPool()).query<StatusRow>(STATUS_SQL, [repositoryId, snapshotId, ANALYSIS_PIPELINE_VERSION, ANALYSIS_PARSER_VERSION]);
    const row = result.rows[0];
    if (!row || !row.snapshotId) return { kind: "not_found" };
    if (Buffer.byteLength(JSON.stringify(row.runs ?? []), "utf8") > ANALYSIS_READ_LIMITS.maxCoverageBytes) return { kind: "database_failure" };
    const runs = (row.runs ?? []).map(publicRun);
    const current = runs.find((run) => run.pipelineVersion === ANALYSIS_PIPELINE_VERSION && run.parserVersion === ANALYSIS_PARSER_VERSION) ?? null;
    return { kind: "ok", value: {
      repositoryId: row.repositoryId, snapshot: { id: row.snapshotId, commitSha: row.commitSha, finishedAt: row.snapshotFinishedAt },
      recommendedPublishedRunId: row.recommendedRunId,
      state: current?.status ?? "not_started", currentRun: current, runs, runCount: row.runCount, runsTruncated: row.runsTruncated,
    } };
  } catch { return { kind: "database_failure" }; }
}
interface StatusRow { repositoryId: string; snapshotId: string | null; commitSha: string | null; snapshotFinishedAt: string | null; recommendedRunId: string | null; runs: unknown[] | null; runCount: number; runsTruncated: boolean }
const STATUS_SQL = `WITH snapshot AS (
  SELECT repository.id AS repository_id, job.id AS snapshot_id, job.commit_sha, job.finished_at
  FROM repositories repository JOIN indexing_jobs job ON job.repository_id = repository.id
  WHERE repository.id = $1::uuid AND job.id = $2::uuid AND job.status = 'succeeded'
), all_runs AS (
  SELECT run.id, run.snapshot_id, run.pipeline_version, run.parser_version, run.status, run.attempt_count,
    run.files_total, run.files_processed, run.files_analyzed, run.files_skipped, run.symbols_total,
    run.references_total, run.coverage_complete, run.coverage_reasons,
    run.failure_code, run.created_at, run.started_at, run.finished_at
  FROM analysis_runs run JOIN snapshot ON snapshot.snapshot_id = run.snapshot_id
), selected_runs AS (
  SELECT id, snapshot_id, pipeline_version, parser_version, status, attempt_count, files_total, files_processed,
    files_analyzed, files_skipped, symbols_total, references_total, coverage_complete, coverage_reasons,
    failure_code, created_at, started_at, finished_at
  FROM all_runs ORDER BY (pipeline_version = $3 AND parser_version = $4) DESC,
    finished_at DESC NULLS LAST, created_at DESC, id DESC LIMIT ${ANALYSIS_READ_LIMITS.maxStatusRuns}
), recommended AS (
  SELECT id FROM all_runs WHERE status IN ('succeeded','partial')
    ORDER BY (pipeline_version = $3 AND parser_version = $4) DESC, finished_at DESC, id DESC LIMIT 1
)
SELECT snapshot.repository_id AS "repositoryId", snapshot.snapshot_id AS "snapshotId", snapshot.commit_sha AS "commitSha",
  snapshot.finished_at AS "snapshotFinishedAt", (SELECT id FROM recommended) AS "recommendedRunId",
  totals.run_count AS "runCount", totals.run_count > ${ANALYSIS_READ_LIMITS.maxStatusRuns} AS "runsTruncated",
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id', id, 'snapshotId', snapshot_id, 'pipelineVersion', pipeline_version, 'parserVersion', parser_version,
    'status', status, 'attemptCount', attempt_count, 'filesTotal', files_total, 'filesProcessed', files_processed,
    'filesAnalyzed', files_analyzed, 'filesSkipped', files_skipped, 'symbolsTotal', symbols_total,
    'referencesTotal', references_total, 'coverageComplete', coverage_complete,
    'coverage', jsonb_build_object('complete', coverage_complete, 'reasons',
      COALESCE((SELECT jsonb_agg(reason ORDER BY ordinal) FROM jsonb_array_elements(coverage_reasons)
        WITH ORDINALITY AS reasons(reason, ordinal) WHERE ordinal <= 20), '[]'::jsonb),
      'reasonsTruncated', jsonb_array_length(coverage_reasons) > 20,
      'totalFiles', files_total, 'analyzedFiles', files_analyzed, 'skippedFiles', files_skipped,
      'processedReferences', references_total),
    'failure', CASE WHEN failure_code IS NULL THEN NULL ELSE jsonb_build_object('code', failure_code, 'message',
      CASE failure_code WHEN 'analysis_timeout' THEN 'Analysis exceeded its time limit.'
        WHEN 'analysis_interrupted' THEN 'Analysis was interrupted.'
        WHEN 'analysis_persistence_failed' THEN 'Analysis results could not be saved.'
        WHEN 'analysis_unavailable' THEN 'Analysis is temporarily unavailable.'
        ELSE 'Analysis could not be completed.' END) END,
    'createdAt', created_at,
    'startedAt', started_at, 'finishedAt', finished_at
  ) ORDER BY (pipeline_version = $3 AND parser_version = $4) DESC, finished_at DESC NULLS LAST, created_at DESC, id DESC) FROM selected_runs), '[]'::jsonb) AS runs
FROM snapshot CROSS JOIN (SELECT count(*)::integer AS run_count FROM all_runs) totals`;
function publicRun(value: unknown): Record<string, unknown> {
  if (!record(value)) return {};
  const { id, snapshotId, pipelineVersion, parserVersion, status, attemptCount, filesTotal, filesProcessed, filesAnalyzed,
  filesSkipped, symbolsTotal, referencesTotal, coverageComplete, coverage, failure, createdAt, startedAt, finishedAt } = value;
  const progressPercent = typeof filesTotal === "number" && typeof filesProcessed === "number"
    ? filesTotal === 0 ? status === "succeeded" || status === "partial" ? 100 : 0 : Math.floor(filesProcessed / filesTotal * 100)
    : null;
  return { id, snapshotId, pipelineVersion, parserVersion, status, attemptCount, filesTotal, filesProcessed, progressPercent, filesAnalyzed,
    filesSkipped, symbolsTotal, referencesTotal, coverageComplete, coverage, failure, createdAt, startedAt, finishedAt };
}

export async function getAnalysisSymbols(input: { scope: ReadScope; fileId: string | null; limit: number; cursor: ReadCursor | null }, options: { pool?: Queryable } = {}): Promise<ReadResult<{ items: Record<string, unknown>[]; nextCursor: string | null }>> {
  try {
    const pool = options.pool ?? getPool();
    if (!(await isPublishedScope(pool, input.scope, input.fileId)).rows[0]) return { kind: "not_found" };
    const result = await pool.query<SymbolRow>(SYMBOLS_SQL, [input.scope.repositoryId, input.scope.snapshotId, input.scope.analysisRunId, input.fileId, input.cursor?.key[0] ?? null, input.cursor?.key[1] ?? null, input.cursor?.key[2] ?? null, input.cursor?.key[3] ?? null, input.limit + 1]);
    const hasMore = result.rows.length > input.limit;
    const rows = result.rows.slice(0, input.limit);
    const last = rows.at(-1);
    return { kind: "ok", value: { items: rows.map(symbolPublicFields), nextCursor: hasMore && last ? encodeAnalysisCursor({ ...input.scope, filter: input.fileId ?? "", key: [last.filePath, String(last.startOffset), last.fileId, String(last.ordinal)] }) : null } };
  } catch { return { kind: "database_failure" }; }
}
interface SymbolRow { id: string; fileId: string; filePath: string; name: string; kind: string; parentName: string | null; parentKind: string | null; exportMetadata: Record<string, unknown>; startOffset: number; endOffset: number; startLine: number; startColumn: number; endLine: number; endColumn: number; ordinal: number }
function symbolPublicFields(r: SymbolRow) { return { id: r.id, file: { id: r.fileId, path: r.filePath }, name: r.name, kind: r.kind, parent: r.parentName ? { name: r.parentName, kind: r.parentKind } : null, export: r.exportMetadata, range: { start: { offset: r.startOffset, line: r.startLine, column: r.startColumn }, end: { offset: r.endOffset, line: r.endLine, column: r.endColumn } } }; }
const SYMBOLS_SQL = `SELECT symbol.id, symbol.file_id AS "fileId", file.path AS "filePath", symbol.name, symbol.kind,
  symbol.parent_name AS "parentName", symbol.parent_kind AS "parentKind", symbol.export_metadata AS "exportMetadata",
  symbol.start_offset AS "startOffset", symbol.end_offset AS "endOffset", symbol.start_line AS "startLine",
  symbol.start_column AS "startColumn", symbol.end_line AS "endLine", symbol.end_column AS "endColumn", symbol.ordinal
FROM analysis_symbols symbol JOIN analysis_runs run ON run.id = symbol.run_id AND run.snapshot_id = symbol.snapshot_id
JOIN indexing_jobs snapshot ON snapshot.id = run.snapshot_id AND snapshot.repository_id = run.repository_id
JOIN repository_files file ON file.id = symbol.file_id AND file.indexing_job_id = run.snapshot_id
WHERE run.repository_id = $1::uuid AND run.snapshot_id = $2::uuid AND run.id = $3::uuid
  AND snapshot.status = 'succeeded' AND run.status IN ('succeeded','partial') AND ($4::uuid IS NULL OR symbol.file_id = $4::uuid)
  AND ($5::text IS NULL OR (file.path COLLATE "C", symbol.start_offset, symbol.file_id, symbol.ordinal) > ($5::text COLLATE "C", $6::integer, $7::uuid, $8::integer))
ORDER BY file.path COLLATE "C", symbol.start_offset, symbol.file_id, symbol.ordinal LIMIT $9`;

export async function getFileDependencies(input: { scope: ReadScope; fileId: string; direction: "incoming" | "outgoing"; limit: number; cursor: ReadCursor | null }, options: { pool?: Queryable } = {}): Promise<ReadResult<{ items: Record<string, unknown>[]; nextCursor: string | null }>> {
  try {
    const pool = options.pool ?? getPool();
    if (!(await isPublishedScope(pool, input.scope, input.fileId)).rows[0]) return { kind: "not_found" };
    const result = await pool.query<ReferenceRow>(REFERENCES_SQL, [input.scope.repositoryId, input.scope.snapshotId, input.scope.analysisRunId, input.fileId, input.direction, input.cursor?.key[0] ?? null, input.cursor?.key[1] ?? null, input.cursor?.key[2] ?? null, input.limit + 1]);
    const hasMore = result.rows.length > input.limit;
    const rows = result.rows.slice(0, input.limit);
    const last = rows.at(-1);
    return { kind: "ok", value: { items: rows.map(referencePublicFields), nextCursor: hasMore && last ? encodeAnalysisCursor({ ...input.scope, filter: `${input.fileId}:${input.direction}`, key: [last.sourcePath, String(last.startOffset), last.id] }) : null } };
  } catch { return { kind: "database_failure" }; }
}
interface ReferenceRow { id: string; sourceFileId: string; sourcePath: string; targetFileId: string | null; targetPath: string | null; kind: string; specifier: string | null; specifierTruncated: boolean; resolutionStatus: string; resolutionReason: string | null; externalKind: string | null; typeOnly: boolean; bindings: unknown[]; startOffset: number; endOffset: number; startLine: number; startColumn: number; endLine: number; endColumn: number }
function referencePublicFields(r: ReferenceRow) { return { id: r.id, source: { fileId: r.sourceFileId, path: r.sourcePath }, target: r.targetFileId ? { fileId: r.targetFileId, path: r.targetPath } : null, kind: r.kind, specifier: r.specifier, specifierTruncated: r.specifierTruncated, resolutionStatus: r.resolutionStatus, resolutionReason: r.resolutionReason, externalKind: r.externalKind, typeOnly: r.typeOnly, bindings: r.bindings, range: { start: { offset: r.startOffset, line: r.startLine, column: r.startColumn }, end: { offset: r.endOffset, line: r.endLine, column: r.endColumn } } }; }
const REFERENCES_SQL = `SELECT ref.id, ref.source_file_id AS "sourceFileId", source.path AS "sourcePath",
  ref.target_file_id AS "targetFileId", target.path AS "targetPath", ref.kind, ref.specifier,
  ref.specifier_truncated AS "specifierTruncated", ref.resolution_status AS "resolutionStatus",
  ref.resolution_reason AS "resolutionReason", ref.external_kind AS "externalKind", ref.type_only AS "typeOnly",
  ref.bindings, ref.start_offset AS "startOffset", ref.end_offset AS "endOffset", ref.start_line AS "startLine",
  ref.start_column AS "startColumn", ref.end_line AS "endLine", ref.end_column AS "endColumn"
FROM analysis_references ref JOIN analysis_runs run ON run.id = ref.run_id AND run.snapshot_id = ref.snapshot_id
JOIN indexing_jobs snapshot ON snapshot.id = run.snapshot_id AND snapshot.repository_id = run.repository_id
JOIN repository_files source ON source.id = ref.source_file_id AND source.indexing_job_id = run.snapshot_id
LEFT JOIN repository_files target ON target.id = ref.target_file_id AND target.indexing_job_id = run.snapshot_id
WHERE run.repository_id = $1::uuid AND run.snapshot_id = $2::uuid AND run.id = $3::uuid
  AND snapshot.status = 'succeeded' AND run.status IN ('succeeded','partial')
  AND (ref.resolution_status <> 'internal' OR target.id IS NOT NULL) AND
  (($5 = 'outgoing' AND ref.source_file_id = $4::uuid) OR ($5 = 'incoming' AND ref.target_file_id = $4::uuid))
  AND ($6::text IS NULL OR (source.path COLLATE "C", ref.start_offset, ref.id) > ($6::text COLLATE "C", $7::integer, $8::uuid))
ORDER BY source.path COLLATE "C", ref.start_offset, ref.id LIMIT $9`;

async function isPublishedScope(pool: Queryable, scope: ReadScope, fileId: string | null) {
  return pool.query(`SELECT 1 FROM analysis_runs run
    JOIN indexing_jobs snapshot ON snapshot.id = run.snapshot_id AND snapshot.repository_id = run.repository_id
    WHERE run.repository_id = $1::uuid AND run.snapshot_id = $2::uuid AND run.id = $3::uuid
      AND snapshot.status = 'succeeded' AND run.status IN ('succeeded','partial')
      AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM repository_files file WHERE file.id = $4::uuid AND file.indexing_job_id = run.snapshot_id)) LIMIT 1`,
  [scope.repositoryId, scope.snapshotId, scope.analysisRunId, fileId]);
}

export async function getDependencyGraph(input: { scope: ReadScope; nodeLimit: number; edgeLimit: number }, options: { pool?: Queryable } = {}): Promise<ReadResult<Record<string, unknown>>> {
  try {
    const pool = options.pool ?? getPool();
    const scopeResult = await pool.query<GraphRunRow>(GRAPH_SCOPE_SQL, [input.scope.repositoryId, input.scope.snapshotId, input.scope.analysisRunId]);
    const run = scopeResult.rows[0];
    if (!run) return { kind: "not_found" };
    if (Buffer.byteLength(JSON.stringify(run.coverageReport), "utf8") > ANALYSIS_READ_LIMITS.maxCoverageBytes) return { kind: "database_failure" };
    const [nodeResult, edgeResult] = await Promise.all([
      pool.query<GraphNodeRow>(GRAPH_NODES_SQL, [input.scope.repositoryId, input.scope.snapshotId, input.scope.analysisRunId, 1_001]),
      pool.query<GraphEdgeRow>(GRAPH_EDGES_SQL, [input.scope.repositoryId, input.scope.snapshotId, input.scope.analysisRunId, ANALYSIS_READ_LIMITS.maxGraphSourceRows]),
    ]);
    if (nodeResult.rows.length > 1_000 || edgeResult.rows.length >= ANALYSIS_READ_LIMITS.maxGraphSourceRows) return { kind: "database_failure" };
    const allNodes = nodeResult.rows;
    const allEdges = aggregateEdges(edgeResult.rows);
    const selectedNodes = allNodes.slice(0, input.nodeLimit);
    const selectedPaths = new Set(selectedNodes.map((n) => n.path));
    const selectedEdges = allEdges.filter((e) => selectedPaths.has(e.fromPath) && selectedPaths.has(e.toPath)).slice(0, input.edgeLimit);
    const cycles = cyclicComponents(allNodes.map((n) => n.path), allEdges);
    const nodeIds = new Map(selectedNodes.map((n) => [n.path, n.fileId]));
    const nodes = selectedNodes.map((n) => ({ id: n.fileId, path: n.path, outcome: n.outcome }));
    const edges = selectedEdges.map((e) => ({ sourceFileId: nodeIds.get(e.fromPath)!, targetFileId: nodeIds.get(e.toPath)!, sourcePath: e.fromPath, targetPath: e.toPath, referenceCount: e.referenceCount, typeOnlyReferenceCount: e.typeOnlyReferenceCount, potentiallyRuntimeReferenceCount: e.potentiallyRuntimeReferenceCount, evidence: e.evidence }));
    const truncatedNodes = allNodes.length > selectedNodes.length;
    const totalEdges = allEdges.length;
    const truncatedEdges = selectedEdges.length < allEdges.filter((e) => selectedPaths.has(e.fromPath) && selectedPaths.has(e.toPath)).length || allEdges.some((e) => !selectedPaths.has(e.fromPath) || !selectedPaths.has(e.toPath));
    const responseTruncated = truncatedNodes || truncatedEdges;
    const coverageComplete = record(run.coverageReport) && run.coverageReport.complete === true;
    return { kind: "ok", value: { repositoryId: input.scope.repositoryId, snapshotId: input.scope.snapshotId, analysisRunId: input.scope.analysisRunId, pipelineVersion: run.pipelineVersion, parserVersion: run.parserVersion, status: run.status, coverage: run.coverageReport, graph: { nodes, edges, cycles: { components: cycles, basis: coverageComplete ? "complete_persisted_analysis" : "partial_persisted_analysis", analysisCoverageComplete: coverageComplete, responseTruncated, absenceIsMeaningful: coverageComplete }, truncation: { truncated: responseTruncated, nodesReturned: nodes.length, nodesOmitted: Math.max(0, allNodes.length - nodes.length), edgesReturned: edges.length, edgesOmitted: Math.max(0, totalEdges - edges.length) } } } };
  } catch { return { kind: "database_failure" }; }
}
interface GraphRunRow { pipelineVersion: string; parserVersion: string; status: "succeeded" | "partial"; coverageReport: unknown }
interface GraphNodeRow { fileId: string; path: string; outcome: string }
interface GraphEdgeRow { sourceFileId: string; sourcePath: string; targetFileId: string; targetPath: string; kind: string; typeOnly: boolean; bindings: unknown[]; startOffset: number }
const GRAPH_SCOPE_SQL = `SELECT run.pipeline_version AS "pipelineVersion", run.parser_version AS "parserVersion", run.status, run.coverage_report AS "coverageReport"
FROM analysis_runs run JOIN indexing_jobs snapshot ON snapshot.id = run.snapshot_id AND snapshot.repository_id = run.repository_id
WHERE run.repository_id = $1::uuid AND run.snapshot_id = $2::uuid AND run.id = $3::uuid
AND snapshot.status = 'succeeded' AND run.status IN ('succeeded','partial') LIMIT 1`;
const GRAPH_NODES_SQL = `SELECT file.id AS "fileId", file.path, result.outcome FROM analysis_file_results result
JOIN analysis_runs run ON run.id = result.run_id AND run.snapshot_id = result.snapshot_id
JOIN indexing_jobs snapshot ON snapshot.id = run.snapshot_id AND snapshot.repository_id = run.repository_id
JOIN repository_files file ON file.id = result.file_id AND file.indexing_job_id = run.snapshot_id
WHERE run.repository_id = $1::uuid AND run.snapshot_id = $2::uuid AND run.id = $3::uuid
AND snapshot.status = 'succeeded' AND run.status IN ('succeeded','partial') ORDER BY file.path COLLATE "C", file.id LIMIT $4`;
const GRAPH_EDGES_SQL = `SELECT ref.source_file_id AS "sourceFileId", source.path AS "sourcePath", ref.target_file_id AS "targetFileId", target.path AS "targetPath", ref.kind, ref.type_only AS "typeOnly", ref.bindings, ref.start_offset AS "startOffset"
FROM analysis_references ref JOIN analysis_runs run ON run.id = ref.run_id AND run.snapshot_id = ref.snapshot_id
JOIN indexing_jobs snapshot ON snapshot.id = run.snapshot_id AND snapshot.repository_id = run.repository_id
JOIN repository_files source ON source.id = ref.source_file_id AND source.indexing_job_id = run.snapshot_id
JOIN repository_files target ON target.id = ref.target_file_id AND target.indexing_job_id = run.snapshot_id
WHERE run.repository_id = $1::uuid AND run.snapshot_id = $2::uuid AND run.id = $3::uuid AND ref.resolution_status = 'internal'
AND snapshot.status = 'succeeded' AND run.status IN ('succeeded','partial')
ORDER BY source.path COLLATE "C", target.path COLLATE "C", ref.start_offset, ref.id LIMIT $4`;
interface GraphEdge { fromPath: string; toPath: string; referenceCount: number; typeOnlyReferenceCount: number; potentiallyRuntimeReferenceCount: number; evidence: Array<{ kind: string; typeOnly: boolean; startOffset: number }> }
function aggregateEdges(rows: GraphEdgeRow[]): GraphEdge[] {
  const map = new Map<string, GraphEdge>();
  for (const r of rows) { const key = `${r.sourceFileId}:${r.targetFileId}`; const edge = map.get(key) ?? { fromPath: r.sourcePath, toPath: r.targetPath, referenceCount: 0, typeOnlyReferenceCount: 0, potentiallyRuntimeReferenceCount: 0, evidence: [] }; const typeOnly = isEffectivelyTypeOnly(r.typeOnly, r.bindings); edge.referenceCount++; if (typeOnly) edge.typeOnlyReferenceCount++; else edge.potentiallyRuntimeReferenceCount++; if (edge.evidence.length < 5) edge.evidence.push({ kind: r.kind, typeOnly, startOffset: r.startOffset }); map.set(key, edge); }
  return [...map.values()].sort((a,b) => compareText(a.fromPath,b.fromPath) || compareText(a.toPath,b.toPath));
}
function cyclicComponents(paths: string[], edges: GraphEdge[]): string[][] {
  const adjacency = new Map(paths.map(p => [p, [] as string[]])); const reverse = new Map(paths.map(p => [p, [] as string[]])); const self = new Set<string>();
  for (const e of edges) { adjacency.get(e.fromPath)?.push(e.toPath); reverse.get(e.toPath)?.push(e.fromPath); if (e.fromPath === e.toPath) self.add(e.fromPath); }
  const visited = new Set<string>(), order: string[] = [];
  for (const start of paths) { if (visited.has(start)) continue; visited.add(start); const stack=[{p:start,i:0}]; while(stack.length){const f=stack[stack.length-1], ns=adjacency.get(f.p)??[]; if(f.i<ns.length){const n=ns[f.i++];if(!visited.has(n)){visited.add(n);stack.push({p:n,i:0});}}else{order.push(f.p);stack.pop();}} }
  const assigned = new Set<string>(), cycles:string[][]=[];
  for(let i=order.length-1;i>=0;i--){const start=order[i];if(assigned.has(start))continue;const component:string[]=[],stack=[start];assigned.add(start);while(stack.length){const p=stack.pop()!;component.push(p);for(const n of reverse.get(p)??[])if(!assigned.has(n)){assigned.add(n);stack.push(n);}} component.sort();if(component.length>1||self.has(component[0]))cycles.push(component);}
  return cycles.sort((a,b)=>compareText(a[0],b[0]));
}
function record(x: unknown): x is Record<string, unknown> { return typeof x === "object" && x !== null && !Array.isArray(x); }
function isEffectivelyTypeOnly(statementTypeOnly: boolean, bindings: unknown): boolean {
  return statementTypeOnly || (Array.isArray(bindings) && bindings.length > 0 && bindings.every((binding) => record(binding) && binding.typeOnly === true));
}
function compareText(a: string,b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
