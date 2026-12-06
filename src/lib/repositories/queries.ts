import type { Pool } from "pg";
import { getPool } from "../db/pool";
import { encodeCursor, type PageCursor } from "../api/pagination";
import { summarizeJob, type JobProgressSummary } from "../indexing/read-models";

const UTC_MICROSECOND = `to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export interface RepositoryReadModel {
  id: string;
  owner: string;
  name: string;
  canonicalFullName: string;
  defaultBranch: string | null;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  activeJob: JobProgressSummary | null;
  latestSuccessfulSnapshot: {
    jobId: string;
    commitSha: string | null;
    finishedAt: string;
    fileCount: number;
  } | null;
}

interface RepositoryRow {
  id: string;
  owner: string;
  name: string;
  canonicalFullName: string;
  defaultBranch: string | null;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  listTimestamp: string;
  activeJobId: string | null;
  activeJobStatus: "queued" | "running" | null;
  activeJobCreatedAt: string | null;
  activeJobStartedAt: string | null;
  activeJobFilesTotal: number | null;
  activeJobFilesProcessed: number | null;
  snapshotJobId: string | null;
  snapshotCommitSha: string | null;
  snapshotFinishedAt: string | null;
  snapshotFileCount: number | null;
}

const SELECT_REPOSITORY = `
  SELECT
    repository.id,
    repository.owner,
    repository.name,
    repository.canonical_full_name AS "canonicalFullName",
    repository.default_branch AS "defaultBranch",
    repository.description,
    ${UTC_MICROSECOND.replace("%s", "repository.created_at")} AS "createdAt",
    ${UTC_MICROSECOND.replace("%s", "repository.updated_at")} AS "updatedAt",
    ${UTC_MICROSECOND.replace("%s", "repository.created_at")} AS "listTimestamp",
    active.id AS "activeJobId",
    active.status AS "activeJobStatus",
    ${UTC_MICROSECOND.replace("%s", "active.created_at")} AS "activeJobCreatedAt",
    ${UTC_MICROSECOND.replace("%s", "active.started_at")} AS "activeJobStartedAt",
    active.files_total AS "activeJobFilesTotal",
    active.files_processed AS "activeJobFilesProcessed",
    snapshot.id AS "snapshotJobId",
    snapshot.commit_sha AS "snapshotCommitSha",
    ${UTC_MICROSECOND.replace("%s", "snapshot.finished_at")} AS "snapshotFinishedAt",
    snapshot.file_count AS "snapshotFileCount"
  FROM repositories AS repository
  LEFT JOIN LATERAL (
    SELECT id, status, created_at, started_at, files_total, files_processed
    FROM indexing_jobs
    WHERE repository_id = repository.id AND status IN ('queued', 'running')
    ORDER BY created_at ASC, id ASC
    LIMIT 1
  ) AS active ON true
  LEFT JOIN LATERAL (
    SELECT job.id, job.commit_sha, job.finished_at,
      (SELECT count(*)::integer FROM repository_files AS file WHERE file.indexing_job_id = job.id) AS file_count
    FROM indexing_jobs AS job
    WHERE job.repository_id = repository.id AND job.status = 'succeeded'
    ORDER BY job.finished_at DESC, job.id DESC
    LIMIT 1
  ) AS snapshot ON true
`;

export async function listRepositoriesPage(input: {
  limit: number;
  cursor: PageCursor | null;
}, pool: Pick<Pool, "query"> = getPool()): Promise<{
  items: RepositoryReadModel[];
  nextCursor: string | null;
}> {
  const comparison = input.cursor
    ? `WHERE (repository.created_at, repository.id) < ($1::timestamptz, $2::uuid)`
    : "";
  const values = input.cursor
    ? [input.cursor.timestamp, input.cursor.id, input.limit + 1]
    : [input.limit + 1];
  const limitParameter = input.cursor ? "$3" : "$1";
  const result = await pool.query<RepositoryRow>(
    `${SELECT_REPOSITORY} ${comparison}
     ORDER BY repository.created_at DESC, repository.id DESC
     LIMIT ${limitParameter}`,
    values,
  );
  const hasMore = result.rows.length > input.limit;
  const rows = result.rows.slice(0, input.limit);
  return {
    items: rows.map(mapRepositoryRow),
    nextCursor: hasMore && rows.length
      ? encodeCursor({ timestamp: rows[rows.length - 1].listTimestamp, id: rows[rows.length - 1].id })
      : null,
  };
}

export async function getRepositoryById(
  repositoryId: string,
  pool: Pick<Pool, "query"> = getPool(),
): Promise<RepositoryReadModel | null> {
  const result = await pool.query<RepositoryRow>(
    `${SELECT_REPOSITORY} WHERE repository.id = $1::uuid LIMIT 1`,
    [repositoryId],
  );
  return result.rows[0] ? mapRepositoryRow(result.rows[0]) : null;
}

export async function repositoryExists(
  repositoryId: string,
  pool: Pick<Pool, "query"> = getPool(),
): Promise<boolean> {
  const result = await pool.query<{ exists: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM repositories WHERE id = $1::uuid) AS exists",
    [repositoryId],
  );
  return result.rows[0]?.exists === true;
}

function mapRepositoryRow(row: RepositoryRow): RepositoryReadModel {
  const activeJob = row.activeJobId && row.activeJobStatus && row.activeJobCreatedAt
    ? summarizeJob({
        id: row.activeJobId,
        status: row.activeJobStatus,
        createdAt: row.activeJobCreatedAt,
        startedAt: row.activeJobStartedAt,
        finishedAt: null,
        filesTotal: row.activeJobFilesTotal,
        filesProcessed: row.activeJobFilesProcessed ?? 0,
        errorCode: null,
      })
    : null;
  return {
    id: row.id,
    owner: row.owner,
    name: row.name,
    canonicalFullName: row.canonicalFullName,
    defaultBranch: row.defaultBranch,
    description: row.description,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    activeJob,
    latestSuccessfulSnapshot: row.snapshotJobId && row.snapshotFinishedAt
      ? {
          jobId: row.snapshotJobId,
          commitSha: row.snapshotCommitSha,
          finishedAt: row.snapshotFinishedAt,
          fileCount: row.snapshotFileCount ?? 0,
        }
      : null,
  };
}
