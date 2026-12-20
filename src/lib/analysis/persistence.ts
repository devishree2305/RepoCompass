import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { getPool } from "../db/pool";
import { classifyStartupFailure, reportStartupFailure, type StartupFailureReason } from "../db/startup-diagnostics";
import { isSafeRelativePosixPath } from "../indexing/file-selection";
import type { AcquiredWorkerLockSession } from "../indexing/lifecycle";
import type { DependencyGraph, GraphResolution } from "./dependency-graph";
import type { ModuleBinding, ParseSummary, ParserDiagnostic, SourceRange, SyntacticModuleReference, SyntacticSymbol } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const SAFE_REASON = /^[a-z][a-z0-9_]{0,63}$/;
const FAILURE_CODES = new Set(["analysis_interrupted", "analysis_timeout", "analysis_persistence_failed", "analysis_unavailable", "unknown_error"]);
const FILE_FAILURE_CODES = new Set([...FAILURE_CODES, "invalid_source", "parser_timeout", "parser_unavailable", "parser_queue_full", "parser_failure"]);
export const ANALYSIS_PERSISTENCE_LIMITS = Object.freeze({ maxFilesPerRun: 1_000, maxFilesPerBatch: 100, maxRowsPerBatch: 10_000, maxBulkInsertRowsPerTable: 3_000, maxBatchBytes: 4 * 1024 * 1024, maxDiagnosticsPerFile: 100, maxCoverageReasons: 100, maxAttempts: 3, maxRecoveryBatch: 100 });

export interface AnalysisRunInput { repositoryId: string; snapshotId: string; pipelineVersion: string; parserVersion: string; filesTotal: number }
export interface AnalysisRun { id: string; repositoryId: string; snapshotId: string; pipelineVersion: string; parserVersion: string; status: "queued" | "running" | "succeeded" | "partial" | "failed"; attemptCount: number; filesTotal: number; filesProcessed: number; filesAnalyzed: number; filesSkipped: number; symbolsTotal: number; referencesTotal: number; coverageComplete: boolean; coverageReasons: string[]; coverageReport: DependencyGraph["coverage"] | null; failureCode: string | null }
export type AnalysisPersistenceResult<T> = { kind: "ok"; value: T } | { kind: "not_found" | "snapshot_unavailable" | "snapshot_target_conflict" | "identity_conflict" | "invalid_transition" | "progress_conflict" | "invalid_input" | "database_failure" | "worker_lock_lost" };
export type CreateAnalysisRunResult = AnalysisPersistenceResult<{ run: AnalysisRun; created: boolean }>;

export interface AnalysisWorkerConnection {
  pool?: Pick<Pool, "connect">;
  /** Mutations use the exact session that owns the worker advisory lock. */
  workerSession?: AcquiredWorkerLockSession;
}

export interface ClaimedAnalysisRun extends AnalysisRun {
  status: "running";
}
export type ClaimAnalysisRunResult = { kind: "claimed"; run: ClaimedAnalysisRun } | { kind: "empty" | "database_failure" | "worker_lock_lost" };
export type ReconcileAnalysisResult = { kind: "reconciled"; examined: number; scheduled: number } | { kind: "database_failure" | "worker_lock_lost" | "invalid_input" };
export type RecoverAnalysisResult = { kind: "recovered"; requeued: number; failed: number } | { kind: "database_failure" | "worker_lock_lost" };

export interface AnalysisReferenceInput {
  reference: SyntacticModuleReference;
  resolution: Pick<GraphResolution, "kind" | "status" | "reason" | "targetPath" | "specifier" | "specifierTruncated" | "range"> & { externalKind?: "node_builtin" | "bare_package" };
  targetFileId?: string;
}
export type AnalysisFileInput =
  | { fileId: string; outcome: "parsed" | "partial"; analysis: ParseSummary; references: readonly AnalysisReferenceInput[] }
  | { fileId: string; outcome: "unsupported" | "skipped" | "failed"; reason: string; analysis?: never; references?: never };
export type AnalysisCoverage = DependencyGraph["coverage"];
export interface AnalysisBatchResult { filesProcessed: number; filesAnalyzed: number; filesSkipped: number; symbolsInserted: number; referencesInserted: number }

type RunRow = AnalysisRun;
type TxResult<T> = { ok: true; value: T } | { ok: false; workerLockLost?: boolean; reason: StartupFailureReason };

export async function createAnalysisRun(input: AnalysisRunInput, options: AnalysisWorkerConnection = {}): Promise<CreateAnalysisRunResult> {
  if (!validRunInput(input)) return { kind: "invalid_input" };
  const result = await transact(options.pool, async (client) => {
    const snapshot = await client.query<{ status: string }>(
      "SELECT status FROM indexing_jobs WHERE id = $1 AND repository_id = $2 FOR SHARE",
      [input.snapshotId, input.repositoryId],
    );
    if (snapshot.rows[0]?.status !== "succeeded") return { kind: "snapshot_unavailable" } as const;
    const inserted = await client.query<RunRow>(
      `INSERT INTO analysis_runs (id, repository_id, snapshot_id, pipeline_version, parser_version, files_total)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (snapshot_id, pipeline_version, parser_version) DO NOTHING
       RETURNING ${RUN_PROJECTION}`,
      [randomUUID(), input.repositoryId, input.snapshotId, input.pipelineVersion, input.parserVersion, input.filesTotal],
    );
    let row = inserted.rows[0];
    if (!row) {
      const existing = await client.query<RunRow>(
        `SELECT ${RUN_PROJECTION} FROM analysis_runs
         WHERE snapshot_id = $1 AND pipeline_version = $2 AND parser_version = $3 FOR UPDATE`,
        [input.snapshotId, input.pipelineVersion, input.parserVersion],
      );
      row = existing.rows[0];
    }
    if (!row) throw new Error("Analysis run identity lookup failed.");
    if (row.repositoryId !== input.repositoryId || row.filesTotal !== input.filesTotal) return { kind: "identity_conflict" } as const;
    return { run: row, created: inserted.rows.length === 1 } as const;
  }, options.workerSession);
  if (!result.ok) return result.workerLockLost ? { kind: "worker_lock_lost" } : { kind: "database_failure" };
  return result.value.kind === "snapshot_unavailable" || result.value.kind === "identity_conflict"
    ? result.value : { kind: "ok", value: result.value };
}

/** Claim one queued analysis run atomically; another worker skips its row lock. */
export async function claimNextQueuedAnalysisRun(options: AnalysisWorkerConnection & { snapshotId?: string } = {}): Promise<ClaimAnalysisRunResult> {
  if (options.snapshotId !== undefined && !isUuid(options.snapshotId)) return { kind: "database_failure" };
  const result = await transact(options.pool, async (client) => {
    const claimed = await client.query<RunRow>(
      `WITH next_run AS (
         SELECT id FROM analysis_runs WHERE status = 'queued'
           AND attempt_count < $2 AND ($1::uuid IS NULL OR snapshot_id = $1)
         ORDER BY created_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE analysis_runs AS run
       SET status = 'running', started_at = now(), finished_at = NULL, failure_code = NULL,
           attempt_count = attempt_count + 1
       FROM next_run WHERE run.id = next_run.id AND run.status = 'queued'
         AND run.attempt_count < $2
       RETURNING ${qualifyRunProjection("run")}`,
      [options.snapshotId ?? null, ANALYSIS_PERSISTENCE_LIMITS.maxAttempts],
    );
    const row = claimed.rows[0];
    return row ? { kind: "claimed", run: row as ClaimedAnalysisRun } as const : { kind: "empty" } as const;
  }, options.workerSession);
  if (!result.ok) return result.workerLockLost ? { kind: "worker_lock_lost" } : { kind: "database_failure" };
  return result.value;
}

/**
 * Bounded idempotent reconciliation for older successful snapshots. Any run
 * status counts as scheduled, so terminal runs are never re-enqueued here.
 */
export async function reconcileSuccessfulSnapshots(
  options: AnalysisWorkerConnection & { limit?: number; repositoryId?: string } = {},
): Promise<ReconcileAnalysisResult> {
  const limit = options.limit ?? 5;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25 || (options.repositoryId !== undefined && !isUuid(options.repositoryId))) return { kind: "invalid_input" };
  const result = await transact(options.pool, async (client) => {
    const candidates = await client.query<{ repositoryId: string; snapshotId: string; filesTotal: number }>(
      `SELECT job.repository_id AS "repositoryId", job.id AS "snapshotId",
              count(file.id)::integer AS "filesTotal"
       FROM indexing_jobs AS job
       LEFT JOIN repository_files AS file ON file.indexing_job_id = job.id AND file.file_type = 'source'
       WHERE job.status = 'succeeded'
         AND ($4::uuid IS NULL OR job.repository_id = $4)
         AND NOT EXISTS (
           SELECT 1 FROM analysis_runs AS existing
           WHERE existing.snapshot_id = job.id
             AND existing.pipeline_version = $1 AND existing.parser_version = $2
         )
       GROUP BY job.id, job.repository_id, job.finished_at
       ORDER BY job.finished_at ASC, job.id ASC
       LIMIT $3`,
      [ANALYSIS_PIPELINE_VERSION, ANALYSIS_PARSER_VERSION, limit, options.repositoryId ?? null],
    );
    let scheduled = 0;
    for (const candidate of candidates.rows) {
      if (!validRunInput({ ...candidate, pipelineVersion: ANALYSIS_PIPELINE_VERSION, parserVersion: ANALYSIS_PARSER_VERSION })) {
        throw new Error("Snapshot analysis manifest exceeded the supported bound.");
      }
      const inserted = await client.query(
        `INSERT INTO analysis_runs (id, repository_id, snapshot_id, pipeline_version, parser_version, files_total)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (snapshot_id, pipeline_version, parser_version) DO NOTHING`,
        [randomUUID(), candidate.repositoryId, candidate.snapshotId, ANALYSIS_PIPELINE_VERSION, ANALYSIS_PARSER_VERSION, candidate.filesTotal],
      );
      scheduled += inserted.rowCount ?? 0;
    }
    return { kind: "reconciled", examined: candidates.rows.length, scheduled } as const;
  }, options.workerSession);
  if (!result.ok) return result.workerLockLost ? { kind: "worker_lock_lost" } : { kind: "database_failure" };
  return result.value;
}

/** Recover interrupted runs only after caller has acquired the worker lock. */
export async function recoverInterruptedAnalysisRuns(
  workerSession: AcquiredWorkerLockSession,
  options: { runId?: string } = {},
): Promise<RecoverAnalysisResult> {
  if (options.runId !== undefined && !isUuid(options.runId)) return { kind: "database_failure" };
  const result = await transact(undefined, async (client) => {
    const stale = await client.query<{ id: string; attemptCount: number; status: string }>(
      `SELECT id, attempt_count AS "attemptCount", status FROM analysis_runs
       WHERE (status = 'running'
          OR (status = 'failed' AND failure_code = ANY($3::text[]) AND attempt_count < $4))
         AND ($2::uuid IS NULL OR id = $2)
       ORDER BY started_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT $1`,
      [ANALYSIS_PERSISTENCE_LIMITS.maxRecoveryBatch, options.runId ?? null, [...RETRYABLE_ANALYSIS_FAILURES], ANALYSIS_PERSISTENCE_LIMITS.maxAttempts],
    );
    let requeued = 0;
    let failed = 0;
    for (const run of stale.rows) {
      if (run.status === "failed" || run.attemptCount < ANALYSIS_PERSISTENCE_LIMITS.maxAttempts) {
        await resetUnpublishedRun(client, run.id);
        requeued += 1;
      } else {
        const updated = await client.query(
          `UPDATE analysis_runs SET status = 'failed', finished_at = now(), failure_code = 'analysis_interrupted'
           WHERE id = $1 AND status = 'running'`, [run.id],
        );
        failed += updated.rowCount ?? 0;
      }
    }
    return { kind: "recovered", requeued, failed } as const;
  }, workerSession);
  if (!result.ok) {
    reportStartupFailure("analysis_recovery", result.reason);
    return result.workerLockLost ? { kind: "worker_lock_lost" } : { kind: "database_failure" };
  }
  return result.value;
}

/** Retry only a failed infrastructure run, within the run-level attempt cap. */
export async function retryFailedAnalysisRun(runId: string, options: AnalysisWorkerConnection = {}): Promise<AnalysisPersistenceResult<null>> {
  if (!isUuid(runId)) return { kind: "invalid_input" };
  const result = await transact(options.pool, async (client) => {
    const state = await client.query<{ status: string; failureCode: string | null; attemptCount: number }>(
      "SELECT status, failure_code AS \"failureCode\", attempt_count AS \"attemptCount\" FROM analysis_runs WHERE id = $1 FOR UPDATE", [runId],
    );
    const run = state.rows[0];
    if (!run) return { kind: "not_found" } as const;
    if (run.status !== "failed" || !RETRYABLE_ANALYSIS_FAILURES.has(run.failureCode ?? "")
      || run.attemptCount >= ANALYSIS_PERSISTENCE_LIMITS.maxAttempts) return { kind: "invalid_transition" } as const;
    await resetUnpublishedRun(client, runId);
    return { kind: "ok", value: null } as const;
  }, options.workerSession);
  return txFailureOrValue(result);
}

export const ANALYSIS_PIPELINE_VERSION = "repo-analysis-m6.4.0";
export const ANALYSIS_PARSER_VERSION = "typescript-5.9.3";
const RETRYABLE_ANALYSIS_FAILURES = new Set(["analysis_timeout", "analysis_persistence_failed", "analysis_unavailable", "unknown_error"]);

export async function startAnalysisRun(runId: string, options: AnalysisWorkerConnection = {}): Promise<AnalysisPersistenceResult<AnalysisRun>> {
  if (!isUuid(runId)) return { kind: "invalid_input" };
  const result = await transact(options.pool, async (client) => {
    const updated = await client.query<RunRow>(
      `UPDATE analysis_runs SET status = 'running', started_at = now(), attempt_count = attempt_count + 1
       WHERE id = $1 AND status = 'queued' AND attempt_count < $2 RETURNING ${RUN_PROJECTION}`,
      [runId, ANALYSIS_PERSISTENCE_LIMITS.maxAttempts],
    );
    return updated.rows[0] ? { kind: "ok", value: updated.rows[0] } as const : await classifyRunFailure(client, runId);
  }, options.workerSession);
  return txFailureOrValue(result);
}

/** Persist each bounded batch atomically; inserted results and counters cannot diverge. */
export async function persistAnalysisBatch(
  runId: string,
  files: readonly AnalysisFileInput[],
  options: AnalysisWorkerConnection = {},
): Promise<AnalysisPersistenceResult<AnalysisBatchResult>> {
  if (!isUuid(runId) || !validBatch(files)) return { kind: "invalid_input" };
  const result = await transact(options.pool, async (client) => {
    const state = await client.query<{ status: string; snapshotId: string; filesTotal: number; filesProcessed: number }>(
      `SELECT status, snapshot_id AS "snapshotId", files_total AS "filesTotal", files_processed AS "filesProcessed"
       FROM analysis_runs WHERE id = $1 FOR UPDATE`, [runId],
    );
    const run = state.rows[0];
    if (!run) return { kind: "not_found" } as const;
    if (run.status !== "running") return { kind: "invalid_transition" } as const;
    if (run.filesProcessed + files.length > run.filesTotal) return { kind: "progress_conflict" } as const;

    const internalTargets = files.flatMap((file) => file.outcome === "parsed" || file.outcome === "partial"
      ? file.references.filter(({ resolution }) => resolution.status === "internal").map(({ resolution, targetFileId }) => ({ id: targetFileId!, path: resolution.targetPath! }))
      : []);
    if (internalTargets.length > 0) {
      const targets = await client.query<{ id: string; path: string }>(
        `SELECT target.id, target.path
         FROM unnest($2::uuid[], $3::text[]) AS expected(id, path)
         JOIN repository_files AS target ON target.id = expected.id AND target.path = expected.path
         WHERE target.indexing_job_id = $1
         FOR KEY SHARE OF target`,
        [run.snapshotId, internalTargets.map(({ id }) => id), internalTargets.map(({ path }) => path)],
      );
      if (targets.rows.length !== internalTargets.length) return { kind: "snapshot_target_conflict" } as const;
    }

    let filesAnalyzed = 0; let filesSkipped = 0; let symbolsInserted = 0; let referencesInserted = 0;
    for (const file of files) {
      const normalized = normalizeFile(file);
      const fileResultId = randomUUID();
      const symbolCount = normalized.analysis?.symbols.length ?? 0;
      const referenceCount = normalized.references.length;
      const p = normalized.analysis;
      await client.query(
        `INSERT INTO analysis_file_results (
          id, run_id, snapshot_id, file_id, outcome, skip_reason, failure_code, parser_language, parser_script_kind, symbol_count, reference_count,
          diagnostics, ast_nodes_visited, traversal_truncated, symbols_truncated, module_references_truncated,
          bindings_truncated, bounded_values_truncated, diagnostics_truncated, result_truncated
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [fileResultId, runId, run.snapshotId, file.fileId, normalized.outcome,
          normalized.outcome === "skipped" || normalized.outcome === "unsupported" ? normalized.reason : null,
          normalized.outcome === "failed" ? normalized.reason : null, p?.language ?? null, p?.scriptKind ?? null, symbolCount, referenceCount,
          JSON.stringify(p?.diagnostics.slice(0, ANALYSIS_PERSISTENCE_LIMITS.maxDiagnosticsPerFile) ?? []),
          p?.astNodesVisited ?? 0, p?.traversalTruncated ?? false, p?.symbolsTruncated ?? false,
          p?.moduleReferencesTruncated ?? false, p?.bindingsTruncated ?? false, p?.boundedValuesTruncated ?? false,
          p?.diagnosticsTruncated ?? false, p?.resultTruncated ?? false],
      );
      if (p) {
        filesAnalyzed += 1;
        if (p.symbols.length) {
          const values: unknown[] = [];
          const tuples = p.symbols.map((symbol, ordinal) => {
            values.push(randomUUID(), runId, run.snapshotId, file.fileId, fileResultId, ordinal,
              symbol.name, symbol.kind, symbol.enclosing?.name ?? null, symbol.enclosing?.kind ?? null,
              JSON.stringify(symbol.export), ...rangeValues(symbol.range));
            return placeholders(values.length - 17, 17);
          });
          await client.query(
            `INSERT INTO analysis_symbols (id, run_id, snapshot_id, file_id, file_result_id, ordinal, name, kind,
              parent_name, parent_kind, export_metadata, start_offset, end_offset, start_line, start_column, end_line, end_column)
             VALUES ${tuples.join(",")}`, values,
          );
          symbolsInserted += p.symbols.length;
        }
        if (normalized.references.length) {
          const values: unknown[] = [];
          const tuples = normalized.references.map(({ reference, resolution, targetFileId }, ordinal) => {
            const targetId = resolution.status === "internal" ? targetFileId : null;
            values.push(randomUUID(), runId, run.snapshotId, file.fileId, fileResultId, targetId, ordinal,
              reference.kind, reference.specifier, reference.specifierTruncated, resolution.status, resolution.reason ?? null,
              resolution.status === "external" ? ("externalKind" in resolution ? resolution.externalKind ?? null : null) : null,
              reference.typeOnly, JSON.stringify(reference.bindings), ...rangeValues(reference.range));
            return placeholders(values.length - 21, 21);
          });
          await client.query(
            `INSERT INTO analysis_references (id, run_id, snapshot_id, source_file_id, source_file_result_id,
              target_file_id, ordinal, kind, specifier, specifier_truncated, resolution_status, resolution_reason,
              external_kind, type_only, bindings, start_offset, end_offset, start_line, start_column, end_line, end_column)
             VALUES ${tuples.join(",")}`, values,
          );
          referencesInserted += normalized.references.length;
        }
      } else {
        filesSkipped += 1;
      }
    }
    const progress = await client.query(
      `UPDATE analysis_runs SET files_processed = files_processed + $2,
         files_analyzed = files_analyzed + $3, files_skipped = files_skipped + $4,
         symbols_total = symbols_total + $5, references_total = references_total + $6
       WHERE id = $1 AND status = 'running' AND files_processed + $2 <= files_total`,
      [runId, files.length, filesAnalyzed, filesSkipped, symbolsInserted, referencesInserted],
    );
    if (progress.rowCount !== 1) throw new AbortResult({ kind: "progress_conflict" });
    return { kind: "ok", value: { filesProcessed: files.length, filesAnalyzed, filesSkipped, symbolsInserted, referencesInserted } } as const;
  }, options.workerSession);
  return txFailureOrValue(result);
}

export async function completeAnalysisRun(
  runId: string,
  coverage: AnalysisCoverage,
  options: AnalysisWorkerConnection = {},
): Promise<AnalysisPersistenceResult<AnalysisRun>> {
  if (!isUuid(runId) || !validCoverage(coverage)) return { kind: "invalid_input" };
  const result = await transact(options.pool, async (client) => {
    const locked = await client.query<{ status: string; filesTotal: number; filesProcessed: number; filesAnalyzed: number; filesSkipped: number; referencesTotal: number }>(
      "SELECT status, files_total AS \"filesTotal\", files_processed AS \"filesProcessed\", files_analyzed AS \"filesAnalyzed\", files_skipped AS \"filesSkipped\", references_total AS \"referencesTotal\" FROM analysis_runs WHERE id = $1 FOR UPDATE", [runId],
    );
    const run = locked.rows[0];
    if (!run) return { kind: "not_found" } as const;
    if (run.status !== "running") return { kind: "invalid_transition" } as const;
    if (run.filesProcessed !== run.filesTotal || coverage.totalFiles !== run.filesTotal
      || coverage.analyzedFiles !== run.filesAnalyzed || coverage.skippedFileCount !== run.filesSkipped
      || coverage.processedReferenceCount !== run.referencesTotal) return { kind: "progress_conflict" } as const;
    const status = coverage.complete ? "succeeded" : "partial";
    const updated = await client.query<RunRow>(
      `UPDATE analysis_runs SET status = $2, finished_at = now(), coverage_complete = $3, coverage_reasons = $4::jsonb, coverage_report = $5::jsonb
       WHERE id = $1 AND status = 'running' AND files_processed = files_total RETURNING ${RUN_PROJECTION}`,
      [runId, status, coverage.complete, JSON.stringify(coverage.incompleteReasons), JSON.stringify(coverage)],
    );
    const row = updated.rows[0];
    if (!row) throw new AbortResult({ kind: "progress_conflict" });
    return { kind: "ok", value: row } as const;
  }, options.workerSession);
  return txFailureOrValue(result);
}

export async function failAnalysisRun(runId: string, failureCode: unknown, options: AnalysisWorkerConnection = {}): Promise<AnalysisPersistenceResult<null>> {
  if (!isUuid(runId)) return { kind: "invalid_input" };
  const code = typeof failureCode === "string" && FAILURE_CODES.has(failureCode) ? failureCode : "unknown_error";
  const result = await transact(options.pool, async (client) => {
    const updated = await client.query("UPDATE analysis_runs SET status = 'failed', finished_at = now(), failure_code = $2 WHERE id = $1 AND status = 'running'", [runId, code]);
    return updated.rowCount === 1 ? { kind: "ok", value: null } as const : await classifyRunFailure(client, runId);
  }, options.workerSession);
  return txFailureOrValue(result);
}

export async function getPublishedAnalysisRun(
  snapshotId: string, pipelineVersion: string, parserVersion: string,
  options: { pool?: Pick<Pool, "query"> } = {},
): Promise<AnalysisPersistenceResult<AnalysisRun | null>> {
  if (!isUuid(snapshotId) || !VERSION.test(pipelineVersion) || !VERSION.test(parserVersion)) return { kind: "invalid_input" };
  try {
    const result = await (options.pool ?? getPool()).query<RunRow>(
      `SELECT ${RUN_PROJECTION} FROM analysis_runs WHERE snapshot_id = $1 AND pipeline_version = $2 AND parser_version = $3
       AND status IN ('succeeded', 'partial')`, [snapshotId, pipelineVersion, parserVersion],
    );
    return { kind: "ok", value: result.rows[0] ?? null };
  } catch { return { kind: "database_failure" }; }
}

function validRunInput(x: AnalysisRunInput): boolean { return !!x && isUuid(x.repositoryId) && isUuid(x.snapshotId) && typeof x.pipelineVersion === "string" && VERSION.test(x.pipelineVersion) && typeof x.parserVersion === "string" && VERSION.test(x.parserVersion) && safeInt(x.filesTotal) && x.filesTotal <= ANALYSIS_PERSISTENCE_LIMITS.maxFilesPerRun; }
function validCoverage(x: AnalysisCoverage): boolean {
  try {
    return !!x && typeof x.complete === "boolean" && safeInt(x.totalFiles) && safeInt(x.analyzedFiles)
      && safeInt(x.skippedFileCount) && x.totalFiles === x.analyzedFiles + x.skippedFileCount
      && Array.isArray(x.skippedFiles) && x.skippedFiles.length <= 200
      && x.skippedFiles.every((f) => !!f && typeof f.path === "string" && f.path.length <= 1_024 && typeof f.reason === "string" && SAFE_REASON.test(f.reason))
      && typeof x.skippedPathSamplesTruncated === "boolean" && safeInt(x.processedReferenceCount) && safeInt(x.skippedReferenceCount)
      && Array.isArray(x.incompleteReasons) && x.incompleteReasons.length <= ANALYSIS_PERSISTENCE_LIMITS.maxCoverageReasons
      && x.incompleteReasons.every((r) => typeof r === "string" && SAFE_REASON.test(r))
      && new Set(x.incompleteReasons).size === x.incompleteReasons.length
      && (x.complete === (x.incompleteReasons.length === 0 && x.skippedFileCount === 0 && x.skippedReferenceCount === 0))
      && Buffer.byteLength(JSON.stringify(x), "utf8") <= 256 * 1024;
  } catch { return false; }
}
function validBatch(files: readonly AnalysisFileInput[]): boolean {
  try {
    if (!Array.isArray(files) || files.length === 0 || files.length > ANALYSIS_PERSISTENCE_LIMITS.maxFilesPerBatch) return false;
    const ids = new Set<string>(); let rows = files.length; let symbolRows = 0; let referenceRows = 0;
    for (const f of files) {
      if (!f || !isUuid(f.fileId) || ids.has(f.fileId)) return false;
      ids.add(f.fileId);
      if (f.outcome === "parsed" || f.outcome === "partial") {
        if (!validParseSummary(f.analysis) || !Array.isArray(f.references)) return false;
        if ((f.outcome === "partial") !== hasPartialParse(f.analysis)) return false;
        if (f.references.length !== f.analysis.moduleReferences.length || !f.references.every(validReferenceInput)) return false;
        if (f.references.some((value: AnalysisReferenceInput, index: number) => !sameReference(value.reference, f.analysis.moduleReferences[index]))) return false;
        rows += f.analysis.symbols.length + f.references.length;
        symbolRows += f.analysis.symbols.length;
        referenceRows += f.references.length;
      } else if (["unsupported", "skipped", "failed"].includes(f.outcome)) {
        if (f.outcome === "failed" ? (typeof f.reason !== "string" || !FILE_FAILURE_CODES.has(f.reason)) : (typeof f.reason !== "string" || !SAFE_REASON.test(f.reason))) return false;
      } else return false;
    }
    return rows <= ANALYSIS_PERSISTENCE_LIMITS.maxRowsPerBatch
      && symbolRows <= ANALYSIS_PERSISTENCE_LIMITS.maxBulkInsertRowsPerTable
      && referenceRows <= ANALYSIS_PERSISTENCE_LIMITS.maxBulkInsertRowsPerTable
      && Buffer.byteLength(JSON.stringify(files), "utf8") <= ANALYSIS_PERSISTENCE_LIMITS.maxBatchBytes;
  } catch { return false; }
}
function validParseSummary(p: ParseSummary): boolean {
  return !!p && ["javascript", "typescript"].includes(p.language) && ["js", "jsx", "ts", "tsx"].includes(p.scriptKind)
    && ((p.language === "javascript" && (p.scriptKind === "js" || p.scriptKind === "jsx")) || (p.language === "typescript" && (p.scriptKind === "ts" || p.scriptKind === "tsx")))
    && Array.isArray(p.symbols) && p.symbols.every(validSymbol) && Array.isArray(p.moduleReferences) && p.moduleReferences.every(validModuleReference) && Array.isArray(p.diagnostics)
    && p.diagnostics.length <= ANALYSIS_PERSISTENCE_LIMITS.maxDiagnosticsPerFile && p.diagnostics.every(validDiagnostic)
    && safeInt(p.astNodesVisited) && [p.traversalTruncated,p.symbolsTruncated,p.moduleReferencesTruncated,p.bindingsTruncated,p.boundedValuesTruncated,p.diagnosticsTruncated,p.resultTruncated].every((v) => typeof v === "boolean");
}
function hasPartialParse(p: ParseSummary): boolean { return p.diagnostics.length > 0 || p.traversalTruncated || p.symbolsTruncated || p.moduleReferencesTruncated || p.bindingsTruncated || p.boundedValuesTruncated || p.diagnosticsTruncated || p.resultTruncated; }
function validSymbol(s: SyntacticSymbol): boolean { return !!s && typeof s.name === "string" && s.name.length <= 512 && ["function","class","method","constructor","interface","type","enum","variable"].includes(s.kind) && validRange(s.range) && !!s.export && typeof s.export.declarationModifier === "boolean" && typeof s.export.default === "boolean" && Array.isArray(s.export.exportedNames) && s.export.exportedNames.length <= 100 && s.export.exportedNames.every((x) => typeof x === "string" && x.length <= 512) && (!s.enclosing || (typeof s.enclosing.name === "string" && s.enclosing.name.length <= 512 && ["function","class","method","constructor","interface","type","enum","variable"].includes(s.enclosing.kind))); }
function validDiagnostic(d: ParserDiagnostic): boolean { return !!d && Number.isInteger(d.code) && (d.start === null || safeInt(d.start)) && (d.length === null || safeInt(d.length)); }
function validReferenceInput(r: AnalysisReferenceInput): boolean { return !!r && !!r.reference && !!r.resolution && validRange(r.reference.range) && validRange(r.resolution.range) && sameRange(r.reference.range, r.resolution.range) && r.reference.kind === r.resolution.kind && r.reference.specifier === r.resolution.specifier && r.reference.specifierTruncated === r.resolution.specifierTruncated && (r.targetFileId === undefined || isUuid(r.targetFileId)) && (r.resolution.status !== "internal" || (isUuid(r.targetFileId) && typeof r.resolution.targetPath === "string" && isSafeRelativePosixPath(r.resolution.targetPath))) && (r.resolution.status === "internal" || r.targetFileId === undefined) && (r.resolution.reason === undefined || SAFE_REASON.test(r.resolution.reason)) && typeof r.reference.typeOnly === "boolean" && Array.isArray(r.reference.bindings) && r.reference.bindings.every(validBinding) && (r.resolution.status !== "external" || ["node_builtin", "bare_package"].includes(r.resolution.externalKind ?? "")); }
function validModuleReference(r: SyntacticModuleReference): boolean { return !!r && ["import","re-export","local-export","local-alias","export-all","dynamic-import","computed-import","require","nonliteral-require","import-equals","import-type"].includes(r.kind) && (r.specifier === null || (typeof r.specifier === "string" && r.specifier.length <= 512)) && typeof r.specifierTruncated === "boolean" && typeof r.typeOnly === "boolean" && Array.isArray(r.bindings) && r.bindings.every(validBinding) && validRange(r.range); }
function sameReference(a: SyntacticModuleReference, b: SyntacticModuleReference): boolean {
  return a.kind === b.kind && a.specifier === b.specifier && a.specifierTruncated === b.specifierTruncated
    && a.typeOnly === b.typeOnly && JSON.stringify(a.bindings) === JSON.stringify(b.bindings)
    && a.range.start.offset === b.range.start.offset && a.range.start.line === b.range.start.line
    && a.range.start.column === b.range.start.column && a.range.end.offset === b.range.end.offset
    && a.range.end.line === b.range.end.line && a.range.end.column === b.range.end.column;
}
function validBinding(b: ModuleBinding): boolean { return !!b && ["default","named","namespace","side-effect","all"].includes(b.kind) && (b.typeOnly === undefined || typeof b.typeOnly === "boolean") && [b.imported,b.local,b.exported].every((v) => v === undefined || (typeof v === "string" && v.length <= 512)); }
function validRange(r: SourceRange): boolean { return !!r && validPosition(r.start) && validPosition(r.end) && r.end.offset >= r.start.offset && (r.end.line > r.start.line || (r.end.line === r.start.line && r.end.column >= r.start.column)); }
function sameRange(a: SourceRange, b: SourceRange): boolean { return a.start.offset === b.start.offset && a.start.line === b.start.line && a.start.column === b.start.column && a.end.offset === b.end.offset && a.end.line === b.end.line && a.end.column === b.end.column; }
function validPosition(p: SourceRange["start"]): boolean { return !!p && safeInt(p.offset) && Number.isInteger(p.line) && p.line >= 1 && Number.isInteger(p.column) && p.column >= 1; }
function normalizeFile(file: AnalysisFileInput): { outcome: string; reason?: string; analysis?: ParseSummary; references: readonly AnalysisReferenceInput[] } {
  if (file.outcome === "parsed" || file.outcome === "partial") return { outcome: file.outcome, analysis: file.analysis, references: file.references };
  return { outcome: file.outcome, reason: "reason" in file ? file.reason : undefined, references: [] };
}
function rangeValues(r: SourceRange): number[] { return [r.start.offset, r.end.offset, r.start.line, r.start.column, r.end.line, r.end.column]; }
function placeholders(offset: number, count: number): string { return `(${Array.from({ length: count }, (_, i) => `$${offset + i + 1}`).join(",")})`; }
function isUuid(v: unknown): v is string { return typeof v === "string" && UUID.test(v); }
function safeInt(v: unknown): v is number { return Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 2_147_483_647; }

const RUN_PROJECTION = `id, repository_id AS "repositoryId", snapshot_id AS "snapshotId", pipeline_version AS "pipelineVersion", parser_version AS "parserVersion", status, attempt_count AS "attemptCount", files_total AS "filesTotal", files_processed AS "filesProcessed", files_analyzed AS "filesAnalyzed", files_skipped AS "filesSkipped", symbols_total AS "symbolsTotal", references_total AS "referencesTotal", coverage_complete AS "coverageComplete", coverage_reasons AS "coverageReasons", coverage_report AS "coverageReport", failure_code AS "failureCode"`;
class AbortResult extends Error { constructor(readonly value: AnalysisPersistenceResult<never>) { super("Analysis transaction rejected."); } }
class WorkerLockLost extends Error {}
async function classifyRunFailure(client: Pick<PoolClient, "query">, runId: string) { const found = await client.query<{ status: string }>("SELECT status FROM analysis_runs WHERE id = $1", [runId]); return found.rows[0] ? { kind: "invalid_transition" } as const : { kind: "not_found" } as const; }
async function transact<T>(pool: Pick<Pool, "connect"> | undefined, action: (client: PoolClient) => Promise<T>, workerSession?: AcquiredWorkerLockSession): Promise<TxResult<T>> {
  let client: PoolClient | undefined;
  let started = false;
  let beginAttempted = false;
  let discard = false;
  try {
    client = workerSession ? workerSession.client as PoolClient : await (pool ?? getPool()).connect();
    if (workerSession && !(await workerSession.assertHeld())) throw new WorkerLockLost();
    beginAttempted = true;
    await client.query("BEGIN");
    started = true;
    if (workerSession && !(await workerSession.assertHeld())) throw new WorkerLockLost();
    const value = await action(client);
    if (workerSession && !(await workerSession.assertHeld())) throw new WorkerLockLost();
    await client.query("COMMIT");
    started = false;
    return { ok: true, value };
  } catch (error) {
    if (workerSession && beginAttempted && !started) discard = true;
    if (client && started) {
      try { await client.query("ROLLBACK"); }
      catch { discard = true; }
    }
    if (error instanceof AbortResult && !discard) return { ok: true, value: error.value as T };
    return { ok: false, reason: error instanceof WorkerLockLost ? "lock_not_held" : classifyStartupFailure(error),
      ...(error instanceof WorkerLockLost ? { workerLockLost: true } : {}) };
  } finally {
    try {
      if (client && discard) client.release(true);
      else if (client && !workerSession) client.release();
    } catch { /* Safe cleanup only. */ }
  }
}

function txFailureOrValue<T>(result: TxResult<T>): T | { kind: "worker_lock_lost" } | { kind: "database_failure" } {
  return result.ok ? result.value : result.workerLockLost ? { kind: "worker_lock_lost" } : { kind: "database_failure" };
}
function qualifyRunProjection(alias: string): string {
  return RUN_PROJECTION.split(", ").map((column) => column.replace(/^([a-z_]+)/, `${alias}.$1`)).join(", ");
}
async function resetUnpublishedRun(client: Pick<PoolClient, "query">, runId: string): Promise<void> {
  await client.query("DELETE FROM analysis_file_results WHERE run_id = $1", [runId]);
  const updated = await client.query(
    `UPDATE analysis_runs SET status = 'queued', started_at = NULL, finished_at = NULL,
       files_processed = 0, files_analyzed = 0, files_skipped = 0, symbols_total = 0,
       references_total = 0, coverage_complete = false, coverage_reasons = '[]'::jsonb,
       coverage_report = NULL, failure_code = NULL
     WHERE id = $1 AND status IN ('running', 'failed')`, [runId],
  );
  if (updated.rowCount !== 1) throw new Error("Analysis retry transition was inconsistent.");
}
