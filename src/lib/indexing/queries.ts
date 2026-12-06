import type { Pool } from "pg";
import { getPool } from "../db/pool";
import { encodeCursor, type PageCursor } from "../api/pagination";
import { summarizeJob, type JobProgressSummary, type PublicJobStatus } from "./read-models";

export interface ActiveIndexingJob {
  id: string;
  repositoryId: string;
  status: "queued" | "running";
}

/** Find the repository's active job by GitHub's stable numeric repository ID. */
export async function findActiveIndexingJobByGitHubId(
  githubRepoId: number,
  options: { pool?: Pick<Pool, "query"> } = {},
): Promise<ActiveIndexingJob | null> {
  if (!Number.isSafeInteger(githubRepoId) || githubRepoId <= 0) {
    throw new RangeError("A positive safe-integer GitHub repository ID is required.");
  }

  const pool = options.pool ?? getPool();
  const result = await pool.query<ActiveIndexingJob>(
    `
      SELECT
        job.id,
        job.repository_id AS "repositoryId",
        job.status
      FROM indexing_jobs AS job
      JOIN repositories AS repository ON repository.id = job.repository_id
      WHERE repository.github_repo_id = $1
        AND job.status IN ('queued', 'running')
      LIMIT 1
    `,
    [String(githubRepoId)],
  );

  return result.rows[0] ?? null;
}

export interface IndexingJobReadModel extends JobProgressSummary {
  repositoryId: string;
  repository: { canonicalFullName: string };
  requestedRef: string | null;
  commitSha: string | null;
}

interface IndexingJobRow {
  id: string;
  repositoryId: string;
  canonicalFullName: string;
  status: PublicJobStatus;
  requestedRef: string | null;
  commitSha: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  listTimestamp: string;
  filesTotal: number | null;
  filesProcessed: number;
  errorCode: string | null;
}

const JOB_TIMESTAMP = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const JOB_SELECT = `
  SELECT job.id,
    job.repository_id AS "repositoryId",
    repository.canonical_full_name AS "canonicalFullName",
    job.status,
    job.requested_ref AS "requestedRef",
    job.commit_sha AS "commitSha",
    ${JOB_TIMESTAMP("job.created_at")} AS "createdAt",
    ${JOB_TIMESTAMP("job.started_at")} AS "startedAt",
    ${JOB_TIMESTAMP("job.finished_at")} AS "finishedAt",
    ${JOB_TIMESTAMP("job.created_at")} AS "listTimestamp",
    job.files_total AS "filesTotal",
    job.files_processed AS "filesProcessed",
    job.error_code AS "errorCode"
  FROM indexing_jobs AS job
  JOIN repositories AS repository ON repository.id = job.repository_id
`;

export async function listRepositoryIndexingJobsPage(input: {
  repositoryId: string;
  limit: number;
  cursor: PageCursor | null;
}, pool: Pick<Pool, "query"> = getPool()): Promise<{
  items: IndexingJobReadModel[];
  nextCursor: string | null;
}> {
  const comparison = input.cursor
    ? `AND (job.created_at, job.id) < ($2::timestamptz, $3::uuid)`
    : "";
  const values = input.cursor
    ? [input.repositoryId, input.cursor.timestamp, input.cursor.id, input.limit + 1]
    : [input.repositoryId, input.limit + 1];
  const limitParameter = input.cursor ? "$4" : "$2";
  const result = await pool.query<IndexingJobRow>(
    `${JOB_SELECT}
     WHERE job.repository_id = $1::uuid ${comparison}
     ORDER BY job.created_at DESC, job.id DESC
     LIMIT ${limitParameter}`,
    values,
  );
  const hasMore = result.rows.length > input.limit;
  const rows = result.rows.slice(0, input.limit);
  return {
    items: rows.map(mapJobRow),
    nextCursor: hasMore && rows.length
      ? encodeCursor({ timestamp: rows[rows.length - 1].listTimestamp, id: rows[rows.length - 1].id })
      : null,
  };
}

export async function getIndexingJobById(
  jobId: string,
  pool: Pick<Pool, "query"> = getPool(),
): Promise<IndexingJobReadModel | null> {
  const result = await pool.query<IndexingJobRow>(
    `${JOB_SELECT} WHERE job.id = $1::uuid LIMIT 1`,
    [jobId],
  );
  return result.rows[0] ? mapJobRow(result.rows[0]) : null;
}

function mapJobRow(row: IndexingJobRow): IndexingJobReadModel {
  return {
    ...summarizeJob(row),
    repositoryId: row.repositoryId,
    repository: { canonicalFullName: row.canonicalFullName },
    requestedRef: row.requestedRef,
    commitSha: row.commitSha,
  };
}
