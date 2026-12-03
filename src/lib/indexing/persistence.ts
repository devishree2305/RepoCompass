import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { getPool } from "../db/pool";
import type { GitHubRepositoryMetadata } from "../github/client";
import {
  isValidGitHubRepositoryId,
  upsertRepository,
  type PersistedRepository,
} from "../repositories/persistence";

const ACTIVE_JOB_CONSTRAINT = "indexing_jobs_one_active_per_repository_idx";

export interface CreateRepositoryIndexingJobInput {
  repository: GitHubRepositoryMetadata;
  requestedRef: string | null;
  commitSha: string;
}

export interface QueuedIndexingJob {
  id: string;
  repositoryId: string;
  status: "queued";
  requestedRef: string | null;
  commitSha: string;
  filesTotal: number | null;
  filesProcessed: number;
}

export type CreateRepositoryIndexingJobResult =
  | {
      kind: "created";
      repository: PersistedRepository;
      job: QueuedIndexingJob;
    }
  | { kind: "invalid_repository_id" }
  | { kind: "already_active" }
  | { kind: "database_failure" };

interface IndexingJobRow {
  id: string;
  repositoryId: string;
  status: "queued";
  requestedRef: string | null;
  commitSha: string;
  filesTotal: number | null;
  filesProcessed: number;
}

/** Insert a queued job on the caller's transaction client. */
export async function insertQueuedIndexingJob(
  client: Pick<PoolClient, "query">,
  input: {
    repositoryId: string;
    requestedRef: string | null;
    commitSha: string;
  },
): Promise<QueuedIndexingJob> {
  const result = await client.query<IndexingJobRow>(
    `
      INSERT INTO indexing_jobs (
        id,
        repository_id,
        status,
        requested_ref,
        commit_sha,
        files_total,
        files_processed
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING
        id,
        repository_id AS "repositoryId",
        status,
        requested_ref AS "requestedRef",
        commit_sha AS "commitSha",
        files_total AS "filesTotal",
        files_processed AS "filesProcessed"
    `,
    [randomUUID(), input.repositoryId, "queued", input.requestedRef, input.commitSha, null, 0],
  );

  const job = result.rows[0];
  if (!job) {
    throw new Error("Indexing job insert returned no row.");
  }

  return job;
}

/** Upsert repository metadata and create its queued job as one transaction. */
export async function createRepositoryIndexingJob(
  input: CreateRepositoryIndexingJobInput,
  options: { pool?: Pick<Pool, "connect"> } = {},
): Promise<CreateRepositoryIndexingJobResult> {
  if (!isValidGitHubRepositoryId(input.repository.githubRepoId)) {
    return { kind: "invalid_repository_id" };
  }

  let client: PoolClient | undefined;
  let transactionStarted = false;
  let activeJobConflict = false;
  let discardClient = false;

  try {
    const pool = options.pool ?? getPool();
    client = await pool.connect();
    await client.query("BEGIN");
    transactionStarted = true;

    const repository = await upsertRepository(client, input.repository);
    const job = await insertQueuedIndexingJob(client, {
      repositoryId: repository.id,
      requestedRef: input.requestedRef,
      commitSha: input.commitSha,
    });

    await client.query("COMMIT");
    transactionStarted = false;

    return { kind: "created", repository, job };
  } catch (error) {
    activeJobConflict = isActiveJobConflict(error);

    if (client && transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original safe result; never surface database diagnostics.
        discardClient = true;
      }
    }

    if (activeJobConflict) {
      return { kind: "already_active" };
    }

    return { kind: "database_failure" };
  } finally {
    try {
      if (discardClient) {
        client?.release(true);
      } else {
        client?.release();
      }
    } catch {
      // Pool cleanup errors are not returned to callers.
    }
  }
}

function isActiveJobConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;

  const postgresError = error as { code?: unknown; constraint?: unknown };
  return (
    postgresError.code === "23505" &&
    postgresError.constraint === ACTIVE_JOB_CONSTRAINT
  );
}
