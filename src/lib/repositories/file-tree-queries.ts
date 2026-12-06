import type { Pool } from "pg";
import { encodeFileTreeCursor, type FileTreeCursor, type FileTreeNodeType } from "../api/file-tree-cursor";
import { getPool } from "../db/pool";
import { isSafeRelativePosixPath } from "../indexing/file-selection";

const MAX_FILE_SIZE_BYTES = 256 * 1024;

export interface RepositoryFileTreeNode {
  type: FileTreeNodeType;
  name: string;
  path: string;
  hasChildren?: true;
  fileId?: string;
  extension?: string | null;
  fileType?: "source" | "config" | "documentation" | "other";
  language?: string | null;
  sizeBytes?: number;
  isEntryPoint?: boolean;
}

export interface SuccessfulSnapshotSummary {
  id: string;
  commitSha: string | null;
  finishedAt: string;
  fileCount: number;
}

export type RepositoryFileTreeResult =
  | { kind: "repository_not_found" }
  | { kind: "snapshot_not_found" }
  | { kind: "directory_not_found" }
  | {
      kind: "page";
      repositoryId: string;
      snapshot: SuccessfulSnapshotSummary | null;
      path: string;
      children: RepositoryFileTreeNode[];
      nextCursor: string | null;
    };

interface FileTreeRow {
  repositoryId: string;
  snapshotId: string | null;
  commitSha: string | null;
  finishedAt: string | null;
  fileCount: number | null;
  directoryExists: boolean;
  childName: string | null;
  childIsDirectory: boolean | null;
  childFileId: string | null;
  childPath: string | null;
  extension: string | null;
  fileType: "source" | "config" | "documentation" | "other" | null;
  language: string | null;
  sizeBytes: string | null;
  isEntryPoint: boolean | null;
}

const TREE_QUERY = `
  WITH requested_repository AS (
    SELECT id FROM repositories WHERE id = $1::uuid
  ),
  selected_snapshot AS (
    SELECT job.id, job.commit_sha, job.finished_at,
      (SELECT count(*)::integer FROM repository_files AS file WHERE file.indexing_job_id = job.id) AS file_count
    FROM indexing_jobs AS job
    WHERE job.repository_id = (SELECT id FROM requested_repository)
      AND job.status = 'succeeded'
      AND ($2::uuid IS NULL OR job.id = $2::uuid)
    ORDER BY job.finished_at DESC, job.id DESC
    LIMIT 1
  ),
  scoped_files AS (
    SELECT file.id, file.path, file.extension, file.file_type, file.language,
      file.size_bytes, file.is_entry_point,
      CASE WHEN $3::text = '' THEN file.path
           ELSE substring(file.path FROM char_length($3::text) + 2)
      END AS relative_path
    FROM repository_files AS file
    JOIN selected_snapshot AS snapshot ON snapshot.id = file.indexing_job_id
    WHERE $3::text = '' OR starts_with(file.path, $3::text || '/')
  ),
  child_groups AS (
    SELECT split_part(relative_path, '/', 1) AS name,
      bool_or(strpos(relative_path, '/') > 0) AS is_directory
    FROM scoped_files
    GROUP BY split_part(relative_path, '/', 1)
  ),
  child_nodes AS (
    SELECT child.name,
      child.is_directory,
      CASE WHEN child.is_directory THEN NULL::uuid ELSE file.id END AS file_id,
    CASE WHEN child.is_directory
      THEN CASE WHEN $3::text = '' THEN child.name ELSE $3::text || '/' || child.name END
      ELSE file.path
    END AS path,
      CASE WHEN child.is_directory THEN NULL::text ELSE file.extension END AS extension,
      CASE WHEN child.is_directory THEN NULL::text ELSE file.file_type END AS file_type,
      CASE WHEN child.is_directory THEN NULL::text ELSE file.language END AS language,
      CASE WHEN child.is_directory THEN NULL::text ELSE file.size_bytes::text END AS size_bytes,
      CASE WHEN child.is_directory THEN NULL::boolean ELSE file.is_entry_point END AS is_entry_point
    FROM child_groups AS child
    LEFT JOIN scoped_files AS file
      ON NOT child.is_directory AND file.relative_path = child.name
  ),
  directory_state AS (
    SELECT CASE
      WHEN $3::text = '' OR NOT EXISTS (SELECT 1 FROM selected_snapshot) THEN true
      ELSE EXISTS (
        SELECT 1 FROM repository_files AS file
        WHERE file.indexing_job_id = (SELECT id FROM selected_snapshot)
          AND starts_with(file.path, $3::text || '/')
      )
    END AS exists
  ),
  paged_nodes AS (
    SELECT name, is_directory, file_id, path, extension, file_type, language, size_bytes, is_entry_point
    FROM child_nodes
    WHERE $4::integer IS NULL
      OR (CASE WHEN is_directory THEN 0 ELSE 1 END, name COLLATE "C")
        > ($4::integer, $5::text COLLATE "C")
    ORDER BY CASE WHEN is_directory THEN 0 ELSE 1 END, name COLLATE "C"
    LIMIT $6::integer
  )
  SELECT repository.id AS "repositoryId",
    snapshot.id AS "snapshotId",
    snapshot.commit_sha AS "commitSha",
    to_char(snapshot.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "finishedAt",
    snapshot.file_count AS "fileCount",
    directory_state.exists AS "directoryExists",
    node.name AS "childName",
    node.is_directory AS "childIsDirectory",
    node.file_id AS "childFileId",
    node.path AS "childPath",
    node.extension,
    node.file_type AS "fileType",
    node.language,
    node.size_bytes AS "sizeBytes",
    node.is_entry_point AS "isEntryPoint"
  FROM requested_repository AS repository
  CROSS JOIN directory_state
  LEFT JOIN selected_snapshot AS snapshot ON true
  LEFT JOIN paged_nodes AS node ON true
  ORDER BY CASE WHEN node.is_directory THEN 0 WHEN node.name IS NULL THEN 2 ELSE 1 END,
    node.name COLLATE "C"
`;

/** Selects the snapshot and its page in one SQL statement to pin resolution to one database snapshot. */
export async function getRepositoryFileTreePage(input: {
  repositoryId: string;
  path: string;
  snapshotId: string | null;
  limit: number;
  cursor: FileTreeCursor | null;
}, pool: Pick<Pool, "query"> = getPool()): Promise<RepositoryFileTreeResult> {
  const cursorRank = input.cursor ? input.cursor.type === "directory" ? 0 : 1 : null;
  const values = [
    input.repositoryId,
    input.snapshotId,
    input.path,
    cursorRank,
    input.cursor?.name ?? null,
    input.limit + 1,
  ];
  const result = await pool.query<FileTreeRow>(TREE_QUERY, values);
  const first = result.rows[0];
  if (!first) return { kind: "repository_not_found" };
  if (!first.repositoryId) return { kind: "repository_not_found" };
  if (input.snapshotId && !first.snapshotId) return { kind: "snapshot_not_found" };

  const snapshot: SuccessfulSnapshotSummary | null = first.snapshotId && first.finishedAt
    ? {
        id: first.snapshotId,
        commitSha: first.commitSha,
        finishedAt: first.finishedAt,
        fileCount: first.fileCount ?? 0,
      }
    : null;
  if (!snapshot) {
    return {
      kind: "page",
      repositoryId: first.repositoryId,
      snapshot: null,
      path: input.path,
      children: [],
      nextCursor: null,
    };
  }
  if (!first.directoryExists) return { kind: "directory_not_found" };

  const rows = result.rows.filter((row) => row.childName !== null);
  const hasMore = rows.length > input.limit;
  const pageRows = rows.slice(0, input.limit);
  const children = pageRows.map(mapNode);
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last
    ? encodeFileTreeCursor({
        repositoryId: first.repositoryId,
        snapshotId: snapshot.id,
        path: input.path,
        type: last.childIsDirectory ? "directory" : "file",
        name: last.childName!,
      })
    : null;

  return { kind: "page", repositoryId: first.repositoryId, snapshot, path: input.path, children, nextCursor };
}

function mapNode(row: FileTreeRow): RepositoryFileTreeNode {
  if (row.childName === null || row.childIsDirectory === null || row.childPath === null ||
      !isSafeRelativePosixPath(row.childName) || !isSafeRelativePosixPath(row.childPath)) {
    throw new Error("Invalid file tree row.");
  }
  if (row.childIsDirectory) {
    return { type: "directory", name: row.childName, path: row.childPath, hasChildren: true };
  }
  const sizeBytes = Number(row.sizeBytes);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_FILE_SIZE_BYTES ||
      !row.childFileId || !row.fileType || row.isEntryPoint === null) {
    throw new Error("Invalid stored file metadata.");
  }
  return {
    type: "file",
    fileId: row.childFileId,
    name: row.childName,
    path: row.childPath,
    extension: row.extension,
    fileType: row.fileType,
    language: row.language,
    sizeBytes,
    isEntryPoint: row.isEntryPoint,
  };
}
