import { Buffer } from "node:buffer";
import type { AcquiredWorkerLockSession } from "../indexing/lifecycle";
import { classifyRepositoryFile, isSafeRelativePosixPath } from "../indexing/file-selection";
import { buildDependencyGraph, type DependencyGraphFile } from "./dependency-graph";
import {
  ANALYSIS_PERSISTENCE_LIMITS,
  completeAnalysisRun,
  failAnalysisRun,
  persistAnalysisBatch,
  retryFailedAnalysisRun,
  type AnalysisBatchResult,
  type AnalysisFileInput,
  type AnalysisPersistenceResult,
  type ClaimedAnalysisRun,
} from "./persistence";
import { analyzeSnapshotFiles, type RepositoryAnalysisResult } from "./repository-analysis";
import { TypeScriptParser } from "./typescript-parser";
import type { ParseSummary, RepositoryParser, SourceRange, SyntacticModuleReference } from "./types";

export const ANALYSIS_WORKER_LIMITS = Object.freeze({
  deadlineMs: 60_000,
  manifestFiles: 1_000,
  sourceFiles: 250,
  sourceBytes: 10 * 1024 * 1024,
  fileBytes: 256 * 1024,
  sourceReadBatch: 10,
  persistenceBatchFiles: 10,
  symbols: 20_000,
  references: 10_000,
  resultBytes: 8 * 1024 * 1024,
  astNodes: 5_000_000,
});

export interface SnapshotSourceRecord {
  fileId: string;
  path: string;
  language: string | null;
  /** Exact PostgreSQL BIGINT value; pg returns int8 as a decimal string. */
  sizeBytes: bigint;
  hasContent: boolean;
}

interface SnapshotSourceRow extends Omit<SnapshotSourceRecord, "sizeBytes"> {
  sizeBytes: unknown;
}

export interface AnalysisWorkerDependencies {
  createParser(): RepositoryParser & { dispose?(): Promise<void> };
  analyze: typeof analyzeSnapshotFiles;
  persistBatch(runId: string, files: readonly AnalysisFileInput[], session: AcquiredWorkerLockSession): Promise<AnalysisPersistenceResult<AnalysisBatchResult>>;
  complete(runId: string, coverage: RepositoryAnalysisResult["graph"]["coverage"], session: AcquiredWorkerLockSession): Promise<AnalysisPersistenceResult<unknown>>;
  fail(runId: string, code: string, session: AcquiredWorkerLockSession): Promise<AnalysisPersistenceResult<null>>;
  retry(runId: string, session: AcquiredWorkerLockSession): Promise<AnalysisPersistenceResult<null>>;
}

export type ProcessAnalysisResult = "completed" | "retry_queued" | "failed" | "interrupted" | "worker_lock_lost";

export async function processClaimedAnalysisRun(
  run: ClaimedAnalysisRun,
  session: AcquiredWorkerLockSession,
  signal: AbortSignal,
  dependencies: AnalysisWorkerDependencies = createDefaultAnalysisDependencies(),
  deadlineMs: number = ANALYSIS_WORKER_LIMITS.deadlineMs,
): Promise<ProcessAnalysisResult> {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > ANALYSIS_WORKER_LIMITS.deadlineMs) {
    throw new RangeError("Analysis deadline must be a positive value within the configured maximum.");
  }
  const parser = dependencies.createParser();
  const controller = new AbortController();
  let timedOut = false;
  const abortFromParent = () => controller.abort();
  signal.addEventListener("abort", abortFromParent, { once: true });
  if (signal.aborted) controller.abort();
  const deadline = setTimeout(() => { timedOut = true; controller.abort(); }, deadlineMs);
  const disposeOnAbort = () => { void parser.dispose?.().catch(() => undefined); };
  controller.signal.addEventListener("abort", disposeOnAbort, { once: true });

  try {
    assertActive();
    const ownership = await session.assertHeld().catch(() => false);
    if (!ownership) return "worker_lock_lost";

    const snapshot = await loadSnapshotManifest(run, session);
    assertActive();
    if (snapshot.length !== run.filesTotal || snapshot.length > ANALYSIS_WORKER_LIMITS.manifestFiles) {
      return await failAndMaybeRetry("analysis_unavailable");
    }

    const initialSkips = new Map<string, string>();
    const candidateRows: SnapshotSourceRecord[] = [];
    let selectedCount = 0;
    let plannedBytes = 0;
    for (const file of snapshot) {
      if (!isSafeRelativePosixPath(file.path)) { initialSkips.set(file.path, "unsafe_path"); continue; }
      const classification = classifyRepositoryFile(file.path);
      if (classification.language !== "JavaScript" && classification.language !== "TypeScript") {
        initialSkips.set(file.path, "unsupported_language");
      } else if (!file.hasContent) {
        initialSkips.set(file.path, "analysis_content_unavailable");
      } else if (file.sizeBytes > BigInt(ANALYSIS_WORKER_LIMITS.fileBytes)) {
        initialSkips.set(file.path, "analysis_file_size_limit");
      } else if (selectedCount >= ANALYSIS_WORKER_LIMITS.sourceFiles) {
        initialSkips.set(file.path, "analysis_file_limit");
      } else if (file.sizeBytes > ANALYSIS_WORKER_LIMITS.sourceBytes - plannedBytes) {
        initialSkips.set(file.path, "analysis_aggregate_size_limit");
      } else {
        selectedCount += 1;
        // This conversion is safe because this branch has already enforced the
        // per-file byte ceiling (currently 256 KiB).
        plannedBytes += Number(file.sizeBytes);
        candidateRows.push(file);
      }
    }

    const { contentById, aggregateLimitedIds } = await loadSnapshotContent(run.repositoryId, run.snapshotId, candidateRows, session, controller.signal);
    assertActive();
    const selected: Array<{ path: string; content: string }> = [];
    for (const file of candidateRows) {
      const content = contentById.get(file.fileId);
      if (aggregateLimitedIds.has(file.fileId)) {
        initialSkips.set(file.path, "analysis_aggregate_size_limit");
      } else if (content === undefined || BigInt(Buffer.byteLength(content, "utf8")) !== file.sizeBytes) {
        initialSkips.set(file.path, "analysis_content_unavailable");
      } else {
        selected.push({ path: file.path, content });
      }
    }

    const analyzed = await dependencies.analyze(selected, parser, {
      maxFiles: ANALYSIS_WORKER_LIMITS.sourceFiles,
      maxFileBytes: ANALYSIS_WORKER_LIMITS.fileBytes,
      maxAggregateBytes: ANALYSIS_WORKER_LIMITS.sourceBytes,
      maxAstNodes: ANALYSIS_WORKER_LIMITS.astNodes,
      maxReferences: ANALYSIS_WORKER_LIMITS.references,
      maxSymbols: ANALYSIS_WORKER_LIMITS.symbols,
      maxResultBytes: ANALYSIS_WORKER_LIMITS.resultBytes,
      maxSkippedPathSamples: ANALYSIS_WORKER_LIMITS.manifestFiles,
    });
    assertActive();

    const sourceIds = new Map(snapshot.map((file) => [file.path, file.fileId]));
    const parsed = new Map(analyzed.files.map((file) => [file.path, file.analysis]));
    const parserSkips = new Map(analyzed.graph.coverage.skippedFiles.map((item) => [item.path, item.reason]));
    const accepted = new Map<string, ParseSummary>();
    let symbols = 0;
    let references = 0;
    let resultBytes = 0;
    let astNodes = 0;

    for (const file of snapshot) {
      const analysis = parsed.get(file.path);
      if (!analysis || initialSkips.has(file.path)) continue;
      const size = Buffer.byteLength(JSON.stringify(analysis), "utf8");
      const reason = analysis.symbols.length > ANALYSIS_WORKER_LIMITS.symbols - symbols
        ? "analysis_symbol_limit"
        : analysis.moduleReferences.length > ANALYSIS_WORKER_LIMITS.references - references
          ? "analysis_reference_limit"
          : analysis.astNodesVisited > ANALYSIS_WORKER_LIMITS.astNodes - astNodes
            ? "analysis_computation_limit"
            : size > ANALYSIS_WORKER_LIMITS.resultBytes - resultBytes
              ? "analysis_result_limit"
              : undefined;
      if (reason) {
        initialSkips.set(file.path, reason);
        continue;
      }
      accepted.set(file.path, analysis);
      symbols += analysis.symbols.length;
      references += analysis.moduleReferences.length;
      astNodes += analysis.astNodesVisited;
      resultBytes += size;
    }

    for (const file of selected) {
      if (!parsed.has(file.path) && !initialSkips.has(file.path)) {
        initialSkips.set(file.path, parserSkips.get(file.path) ?? "parser_failure");
      }
    }

    const graphInput: DependencyGraphFile[] = snapshot.map((file) => ({
      path: file.path,
      analysis: accepted.get(file.path) ?? null,
      ...(!accepted.has(file.path) ? { skipReason: initialSkips.get(file.path) ?? parserSkips.get(file.path) ?? "analysis_unavailable" } : {}),
    }));
    const graph = buildDependencyGraph(graphInput, {
      maxFiles: ANALYSIS_WORKER_LIMITS.manifestFiles,
      maxReferences: ANALYSIS_WORKER_LIMITS.references,
      maxSkippedPathSamples: 200,
    });
    if (graph.coverage.totalFiles !== run.filesTotal || graph.coverage.analyzedFiles + graph.coverage.skippedFileCount !== run.filesTotal) {
      return await failAndMaybeRetry("analysis_persistence_failed");
    }

    const skipReasons = new Map([...parserSkips, ...initialSkips]);
    const outcomes = buildPersistedFileOutcomes(snapshot, accepted, graph, sourceIds, skipReasons);
    for (const batch of splitPersistenceBatches(outcomes)) {
      assertActive();
      if (!(await session.assertHeld().catch(() => false))) return "worker_lock_lost";
      const saved = await dependencies.persistBatch(run.id, batch, session);
      if (saved.kind === "worker_lock_lost") return "worker_lock_lost";
      if (saved.kind !== "ok") return await failAndMaybeRetry("analysis_persistence_failed");
    }
    assertActive();
    if (!(await session.assertHeld().catch(() => false))) return "worker_lock_lost";
    const completed = await dependencies.complete(run.id, graph.coverage, session);
    if (completed.kind === "worker_lock_lost") return "worker_lock_lost";
    if (completed.kind !== "ok") return await failAndMaybeRetry("analysis_persistence_failed");
    return "completed";
  } catch {
    if (signal.aborted) return "interrupted";
    if (!(await session.assertHeld().catch(() => false))) return "worker_lock_lost";
    try { return await failAndMaybeRetry(timedOut ? "analysis_timeout" : "analysis_unavailable"); }
    catch { return "failed"; }
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", abortFromParent);
    controller.signal.removeEventListener("abort", disposeOnAbort);
    await parser.dispose?.().catch(() => undefined);
  }

  function assertActive(): void {
    if (signal.aborted) throw new Error("Analysis was interrupted.");
    if (timedOut) throw new Error("Analysis deadline exceeded.");
  }

  async function failAndMaybeRetry(code: string): Promise<ProcessAnalysisResult> {
    if (signal.aborted || !(await session.assertHeld().catch(() => false))) return "worker_lock_lost";
    const failed = await dependencies.fail(run.id, code, session);
    if (failed.kind === "worker_lock_lost") return "worker_lock_lost";
    if (failed.kind !== "ok") return "failed";
    const retried = await dependencies.retry(run.id, session);
    if (retried.kind === "worker_lock_lost") return "worker_lock_lost";
    return retried.kind === "ok" ? "retry_queued" : "failed";
  }
}

function buildPersistedFileOutcomes(
  files: readonly SnapshotSourceRecord[],
  parsed: ReadonlyMap<string, ParseSummary>,
  graph: RepositoryAnalysisResult["graph"],
  fileIdByPath: ReadonlyMap<string, string>,
  skipReasons: ReadonlyMap<string, string>,
): AnalysisFileInput[] {
  const resolutionBuckets = new Map<string, typeof graph.resolutions>();
  for (const resolution of graph.resolutions) {
    const key = referenceKey(resolution.sourcePath, resolution);
    const bucket = resolutionBuckets.get(key) ?? [];
    bucket.push(resolution);
    resolutionBuckets.set(key, bucket);
  }
  return files.map((file) => {
    const analysis = parsed.get(file.path);
    if (!analysis) {
      const skipped = skipReasons.get(file.path) ?? graph.coverage.skippedFiles.find((item) => item.path === file.path)?.reason;
      return { fileId: file.fileId, outcome: "skipped", reason: skipped ?? "analysis_unavailable" };
    }
    const references = analysis.moduleReferences.map((reference) => {
      const key = referenceKey(file.path, reference);
      const resolution = resolutionBuckets.get(key)?.shift();
      if (!resolution) throw new Error("Analysis graph did not resolve a persisted module reference.");
      const targetFileId = resolution.status === "internal" && resolution.targetPath
        ? fileIdByPath.get(resolution.targetPath)
        : undefined;
      if (resolution.status === "internal" && !targetFileId) throw new Error("Analysis target was absent from the pinned snapshot manifest.");
      return {
        reference,
        resolution,
        ...(targetFileId ? { targetFileId } : {}),
      };
    });
    return {
      fileId: file.fileId,
      outcome: isPartial(analysis) ? "partial" : "parsed",
      analysis,
      references,
    } as AnalysisFileInput;
  });
}

function referenceKey(path: string, reference: Pick<SyntacticModuleReference, "kind" | "specifier" | "specifierTruncated" | "range"> | { kind: string; specifier: string | null; specifierTruncated: boolean; range: SourceRange }): string {
  return `${path}\0${reference.kind}\0${reference.specifier ?? ""}\0${reference.specifierTruncated}\0${reference.range.start.offset}\0${reference.range.end.offset}`;
}

function isPartial(analysis: ParseSummary): boolean {
  return analysis.diagnostics.length > 0 || analysis.traversalTruncated || analysis.symbolsTruncated
    || analysis.moduleReferencesTruncated || analysis.bindingsTruncated || analysis.boundedValuesTruncated
    || analysis.diagnosticsTruncated || analysis.resultTruncated;
}

function splitPersistenceBatches(files: readonly AnalysisFileInput[]): AnalysisFileInput[][] {
  const output: AnalysisFileInput[][] = [];
  let batch: AnalysisFileInput[] = [];
  let rows = 0;
  let symbols = 0;
  let references = 0;
  let jsonBytes = 2;
  const flush = () => {
    if (batch.length) output.push(batch);
    batch = [];
    rows = 0;
    symbols = 0;
    references = 0;
    jsonBytes = 2;
  };
  for (const file of files) {
    const symbolCount = file.outcome === "parsed" || file.outcome === "partial" ? file.analysis.symbols.length : 0;
    const referenceCount = file.outcome === "parsed" || file.outcome === "partial" ? file.references.length : 0;
    const itemBytes = Buffer.byteLength(JSON.stringify(file), "utf8");
    if (itemBytes + 2 > ANALYSIS_PERSISTENCE_LIMITS.maxBatchBytes) throw new Error("An analysis file result exceeded the persistence bound.");
    const needsFlush = batch.length > 0 && (
      batch.length >= Math.min(ANALYSIS_WORKER_LIMITS.persistenceBatchFiles, ANALYSIS_PERSISTENCE_LIMITS.maxFilesPerBatch)
      || rows + 1 + symbolCount + referenceCount > ANALYSIS_PERSISTENCE_LIMITS.maxRowsPerBatch
      || symbols + symbolCount > ANALYSIS_PERSISTENCE_LIMITS.maxBulkInsertRowsPerTable
      || references + referenceCount > ANALYSIS_PERSISTENCE_LIMITS.maxBulkInsertRowsPerTable
      || jsonBytes + itemBytes + 1 > ANALYSIS_PERSISTENCE_LIMITS.maxBatchBytes
    );
    if (needsFlush) flush();
    batch.push(file);
    rows += 1 + symbolCount + referenceCount;
    symbols += symbolCount;
    references += referenceCount;
    jsonBytes += itemBytes + (batch.length > 1 ? 1 : 0);
  }
  flush();
  return output;
}

async function loadSnapshotManifest(run: ClaimedAnalysisRun, session: AcquiredWorkerLockSession): Promise<SnapshotSourceRecord[]> {
  const result = await session.client.query<SnapshotSourceRow>(
    `SELECT file.id AS "fileId", file.path, file.language, file.size_bytes::text AS "sizeBytes",
            file.content IS NOT NULL AS "hasContent"
     FROM repository_files AS file
     JOIN indexing_jobs AS job ON job.id = file.indexing_job_id
     WHERE job.id = $1 AND job.repository_id = $2 AND job.status = 'succeeded'
       AND file.file_type = 'source'
     ORDER BY file.path ASC, file.id ASC
     LIMIT $3`,
    [run.snapshotId, run.repositoryId, ANALYSIS_WORKER_LIMITS.manifestFiles + 1],
  );
  if (result.rows.length > ANALYSIS_WORKER_LIMITS.manifestFiles) throw new Error("Snapshot source manifest exceeded its bound.");
  const normalized: SnapshotSourceRecord[] = [];
  for (const row of result.rows) {
    if (typeof row.fileId !== "string" || typeof row.path !== "string"
      || (row.language !== null && typeof row.language !== "string")
      || typeof row.sizeBytes !== "string" || !/^(0|[1-9][0-9]*)$/.test(row.sizeBytes)
      || typeof row.hasContent !== "boolean") throw new Error("Snapshot source manifest was invalid.");
    normalized.push({ ...row, sizeBytes: BigInt(row.sizeBytes) });
  }
  return normalized;
}

async function loadSnapshotContent(
  repositoryId: string,
  snapshotId: string,
  candidates: readonly SnapshotSourceRecord[],
  session: AcquiredWorkerLockSession,
  signal: AbortSignal,
): Promise<{ contentById: Map<string, string>; aggregateLimitedIds: Set<string> }> {
  const output = new Map<string, string>();
  const aggregateLimitedIds = new Set<string>();
  let aggregateBytes = 0;
  for (let offset = 0; offset < candidates.length; offset += ANALYSIS_WORKER_LIMITS.sourceReadBatch) {
    if (signal.aborted) throw new Error("Analysis was interrupted.");
    if (!(await session.assertHeld())) throw new Error("Worker lock was lost.");
    const batch = candidates.slice(offset, offset + ANALYSIS_WORKER_LIMITS.sourceReadBatch);
    const result = await session.client.query<{ id: string; path: string; content: string }>(
      `SELECT file.id, file.path, file.content
       FROM repository_files AS file
       JOIN indexing_jobs AS job ON job.id = file.indexing_job_id
       WHERE job.id = $1 AND job.repository_id = $2 AND job.status = 'succeeded'
         AND file.file_type = 'source' AND file.id = ANY($3::uuid[])
         AND file.content IS NOT NULL AND octet_length(file.content) <= $4
       ORDER BY file.path ASC, file.id ASC`,
      [snapshotId, repositoryId, batch.map((file) => file.fileId), ANALYSIS_WORKER_LIMITS.fileBytes],
    );
    for (const row of result.rows) {
      if (typeof row.content === "string" && Buffer.byteLength(row.content, "utf8") <= ANALYSIS_WORKER_LIMITS.fileBytes) {
        const byteLength = Buffer.byteLength(row.content, "utf8");
        if (byteLength > ANALYSIS_WORKER_LIMITS.sourceBytes - aggregateBytes) aggregateLimitedIds.add(row.id);
        else {
          aggregateBytes += byteLength;
          output.set(row.id, row.content);
        }
      }
    }
  }
  return { contentById: output, aggregateLimitedIds };
}

function createDefaultAnalysisDependencies(): AnalysisWorkerDependencies {
  return {
    createParser: () => new TypeScriptParser(),
    analyze: analyzeSnapshotFiles,
    persistBatch: (runId, files, workerSession) => persistAnalysisBatch(runId, files, { workerSession }),
    complete: (runId, coverage, workerSession) => completeAnalysisRun(runId, coverage, { workerSession }),
    fail: (runId, code, workerSession) => failAnalysisRun(runId, code, { workerSession }),
    retry: (runId, workerSession) => retryFailedAnalysisRun(runId, { workerSession }),
  };
}
