import type { Pool } from "pg";
import { getPool } from "../db/pool";

export const MAX_STORED_CONTENT_BYTES = 256 * 1024;

export interface RepositoryFileContent {
  repositoryId: string;
  snapshot: {
    id: string;
    commitSha: string | null;
    finishedAt: string;
    fileCount: number;
  };
  file: {
    id: string;
    path: string;
    language: string | null;
    extension: string | null;
    fileType: "source" | "config" | "documentation" | "other";
    sizeBytes: number;
    isEntryPoint: boolean;
    content: string;
  };
}

export type RepositoryFileContentResult =
  | { kind: "not_found" }
  | { kind: "found"; value: RepositoryFileContent };

interface FileContentRow {
  repositoryId: string;
  snapshotId: string;
  commitSha: string | null;
  finishedAt: string;
  fileCount: number;
  fileId: string;
  path: string;
  language: string | null;
  extension: string | null;
  fileType: "source" | "config" | "documentation" | "other";
  sizeBytes: string;
  isEntryPoint: boolean;
  content: string;
  contentBytes: number;
}

const FILE_CONTENT_QUERY = `
  SELECT repository.id AS "repositoryId",
    job.id AS "snapshotId",
    job.commit_sha AS "commitSha",
    to_char(job.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "finishedAt",
    (SELECT count(*)::integer
     FROM repository_files AS snapshot_file
     WHERE snapshot_file.indexing_job_id = job.id) AS "fileCount",
    file.id AS "fileId",
    file.path,
    file.language,
    file.extension,
    file.file_type AS "fileType",
    file.size_bytes::text AS "sizeBytes",
    file.is_entry_point AS "isEntryPoint",
    file.content,
    octet_length(file.content) AS "contentBytes"
  FROM repositories AS repository
  JOIN indexing_jobs AS job
    ON job.repository_id = repository.id
   AND job.id = $3::uuid
   AND job.status = 'succeeded'
  JOIN repository_files AS file
    ON file.indexing_job_id = job.id
   AND file.id = $2::uuid
  WHERE repository.id = $1::uuid
    AND file.content IS NOT NULL
    AND file.size_bytes <= $4::bigint
    AND octet_length(file.content) <= $4::integer
  LIMIT 1
`;

/** Reads content only from the requested repository's specified successful snapshot. */
export async function getRepositoryFileContent(input: {
  repositoryId: string;
  fileId: string;
  snapshotId: string;
}, pool: Pick<Pool, "query"> = getPool()): Promise<RepositoryFileContentResult> {
  const result = await pool.query<FileContentRow>(FILE_CONTENT_QUERY, [
    input.repositoryId,
    input.fileId,
    input.snapshotId,
    MAX_STORED_CONTENT_BYTES,
  ]);
  const row = result.rows[0];
  if (!row) return { kind: "not_found" };
  if (typeof row.content !== "string") throw new Error("Invalid stored file content metadata.");

  const contentBytes = Buffer.byteLength(row.content, "utf8");
  const sizeBytes = Number(row.sizeBytes);
  if (!Number.isSafeInteger(contentBytes) || contentBytes > MAX_STORED_CONTENT_BYTES ||
      row.contentBytes !== contentBytes || !Number.isSafeInteger(sizeBytes) ||
      sizeBytes !== contentBytes || sizeBytes < 0 ||
      !Number.isSafeInteger(row.fileCount) || row.fileCount < 0 ||
      !row.fileId || !row.snapshotId || !row.repositoryId ||
      !row.path || !row.finishedAt ||
      !["source", "config", "documentation", "other"].includes(row.fileType) ||
      typeof row.isEntryPoint !== "boolean") {
    throw new Error("Invalid stored file content metadata.");
  }

  return {
    kind: "found",
    value: {
      repositoryId: row.repositoryId,
      snapshot: {
        id: row.snapshotId,
        commitSha: row.commitSha,
        finishedAt: row.finishedAt,
        fileCount: row.fileCount,
      },
      file: {
        id: row.fileId,
        path: row.path,
        language: row.language,
        extension: row.extension,
        fileType: row.fileType,
        sizeBytes,
        isEntryPoint: row.isEntryPoint,
        content: row.content,
      },
    },
  };
}
