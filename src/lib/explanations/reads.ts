import type { PoolClient } from "pg";
import { getPool } from "../db/pool";
import { getRepositoryFileContent } from "../repositories/file-content-query";
import type { Coverage, ExplanationRequest, Scope } from "./contracts";

type Connect = () => Promise<PoolClient>;
const connectPool: Connect = () => getPool().connect();
const READ_TIMEOUT_MS = 1_500;

export async function withExplanationRead<T>(
  parentSignal: AbortSignal,
  read: (client: PoolClient, signal: AbortSignal) => Promise<T>,
  connect: Connect = connectPool,
): Promise<T> {
  const started = performance.now();
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
  const expired = () => signal.aborted || performance.now() - started >= READ_TIMEOUT_MS;
  function ensureActive() {
    if (expired()) throw new Error("Explanation database read expired.");
  }
  ensureActive();
  // The shared pool bounds checkout at three seconds. A late checkout is returned
  // without sending SQL, and remains part of retrieval cleanup until it settles.
  const client = await connect();
  let released = false;
  function release(discard: boolean) {
    if (released) return;
    released = true;
    client.release(discard);
  }
  const abort = () => release(true);
  if (expired()) {
    release(false);
    ensureActive();
  }
  signal.addEventListener("abort", abort, { once: true });
  try {
    await client.query("BEGIN READ ONLY");
    ensureActive();
    await client.query("SELECT set_config('statement_timeout', $1, true)", ["750"]);
    ensureActive();
    const result = await read(client, signal);
    ensureActive();
    await client.query("COMMIT");
    ensureActive();
    release(false);
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
    // A failed or interrupted transaction must not be reused by another caller.
    release(true);
  }
}

const scopeSql = `WITH scope AS (
  SELECT r.id AS "repositoryId", j.id AS "snapshotId", j.commit_sha AS "commitSha",
    run.id AS "analysisRunId", run.status AS "analysisStatus",
    run.files_analyzed AS "analyzedFiles", run.files_total AS "eligibleFiles"
  FROM repositories r
  JOIN indexing_jobs j ON j.repository_id = r.id
  LEFT JOIN analysis_runs run ON run.id = $3::uuid AND run.repository_id = r.id
    AND run.snapshot_id = j.id AND run.status IN ('succeeded', 'partial')
  WHERE r.id = $1::uuid AND j.id = $2::uuid AND j.status = 'succeeded'
    AND ($3::uuid IS NULL OR run.id IS NOT NULL)
    AND ($4::uuid IS NULL OR EXISTS (
      SELECT 1 FROM repository_files f WHERE f.indexing_job_id = j.id AND f.id = $4::uuid
    ))
  LIMIT 1
)
SELECT scope.*, counts."indexedFiles", counts."storedTextFiles"
FROM scope
CROSS JOIN LATERAL (
  SELECT count(*)::integer AS "indexedFiles",
    count(*) FILTER (WHERE files.stored)::integer AS "storedTextFiles"
  FROM (
    SELECT f.content IS NOT NULL AS stored
    FROM repository_files f WHERE f.indexing_job_id = scope."snapshotId"
    LIMIT 1001
  ) files
) counts`;

interface ScopeRow extends Scope {
  analysisStatus: "succeeded" | "partial" | null;
  indexedFiles: number;
  storedTextFiles: number;
  analyzedFiles: number | null;
  eligibleFiles: number | null;
}

export interface PinnedCoverage {
  scope: Scope;
  coverage: Omit<Coverage, "retrieval">;
}

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

export async function readExplanationScope(
  input: ExplanationRequest, signal: AbortSignal, connect?: Connect,
): Promise<PinnedCoverage | null> {
  return withExplanationRead(signal, async (client) => {
    const { repositoryId, snapshotId, analysisRunId, focusFileId } = input;
    const result = await client.query<ScopeRow>(scopeSql, [repositoryId, snapshotId, analysisRunId, focusFileId ?? null]);
    const row = result.rows[0];
    if (!row) return null;
    if (row.repositoryId !== repositoryId || row.snapshotId !== snapshotId || row.analysisRunId !== analysisRunId ||
        typeof row.commitSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(row.commitSha) ||
        !count(row.indexedFiles) || row.indexedFiles > 1_000 ||
        !count(row.storedTextFiles) || row.storedTextFiles > row.indexedFiles) {
      throw new Error("Invalid explanation scope.");
    }
    let analysis: Coverage["analysis"] = null;
    if (analysisRunId !== null) {
      if ((row.analysisStatus !== "succeeded" && row.analysisStatus !== "partial") ||
          !count(row.analyzedFiles) || !count(row.eligibleFiles) || row.analyzedFiles > row.eligibleFiles) {
        throw new Error("Invalid explanation analysis coverage.");
      }
      analysis = { status: row.analysisStatus, analyzedFiles: row.analyzedFiles, eligibleFiles: row.eligibleFiles };
    }
    return {
      scope: { repositoryId, snapshotId, analysisRunId, commitSha: row.commitSha },
      coverage: { indexedFiles: row.indexedFiles, storedTextFiles: row.storedTextFiles, analysis },
    };
  }, connect);
}

export function readExplanationFile(scope: Scope, fileId: string, signal: AbortSignal, connect?: Connect) {
  return withExplanationRead(signal, (client) => getRepositoryFileContent({
    repositoryId: scope.repositoryId, snapshotId: scope.snapshotId, fileId,
  }, client), connect);
}

// The public dependencies reader also returns bindings and target metadata.
// Explanation retrieval needs only nearby original ranges and a validated edge.
const referencesSql = `SELECT source.id AS "fileId", source.path,
  ref.start_offset AS "startOffset", ref.end_offset AS "endOffset"
FROM analysis_references ref
JOIN analysis_runs run ON run.id = ref.run_id AND run.snapshot_id = ref.snapshot_id
JOIN indexing_jobs j ON j.id = run.snapshot_id AND j.repository_id = run.repository_id
JOIN repository_files source ON source.id = ref.source_file_id AND source.indexing_job_id = j.id
JOIN repository_files target ON target.id = ref.target_file_id AND target.indexing_job_id = j.id
WHERE j.repository_id = $1::uuid AND j.id = $2::uuid AND j.status = 'succeeded'
  AND run.id = $3::uuid AND run.status IN ('succeeded', 'partial')
  AND ref.source_file_id = $4::uuid AND ref.resolution_status = 'internal'
  AND ref.start_offset BETWEEN greatest(0, $5::integer - 1024) AND $5::integer + 1024
ORDER BY abs(ref.start_offset::bigint - $5::integer), ref.start_offset, ref.ordinal
LIMIT 3`;

export interface ReferenceRange { fileId: string; path: string; startOffset: number; endOffset: number }

export function readExplanationReferences(
  scope: Scope, fileId: string, offset: number, signal: AbortSignal, connect?: Connect,
): Promise<{ ranges: ReferenceRange[]; truncated: boolean }> {
  if (scope.analysisRunId === null) return Promise.resolve({ ranges: [], truncated: false });
  return withExplanationRead(signal, async (client) => {
    const result = await client.query<ReferenceRange>(referencesSql, [
      scope.repositoryId, scope.snapshotId, scope.analysisRunId, fileId, offset,
    ]);
    return { ranges: result.rows.slice(0, 2), truncated: result.rows.length > 2 };
  }, connect);
}
