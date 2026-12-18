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
const PRODUCTION_ADMISSION_LOCK = Object.freeze({ namespace: 1_381_256_275, id: 3 });

// Include all retained attempts, even failed attempts with partial stored files.
// At the existing 20 MiB per-job bound this caps nominal raw source at 240 MiB.
export const PRODUCTION_INDEXING_LIMITS = Object.freeze({
  activeJobs: 2,
  retainedJobs: 12,
});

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
  | { kind: "already_indexed" }
  | { kind: "capacity_reached" }
  | { kind: "storage_full" }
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
  options: { pool?: Pick<Pool, "connect">; enforceProductionAdmission?: boolean } = {},
): Promise<CreateRepositoryIndexingJobResult> {
  if (!isValidGitHubRepositoryId(input.repository.githubRepoId)) {
    return { kind: "invalid_repository_id" };
  }

  let client: PoolClient | undefined;
  let transactionStarted = false;
  let activeJobConflict = false;
  let discardClient = false;
  let connectionLost = false;
  const enforceAdmission = options.enforceProductionAdmission ?? process.env.NODE_ENV === "production";

  function handleConnectionError() {
    connectionLost = true;
    discardClient = true;
  }

  function assertConnection() {
    if (connectionLost) throw new Error("Indexing admission connection lost.");
  }

  try {
    const pool = options.pool ?? getPool();
    client = await pool.connect();
    // Checked-out clients do not have pg-pool's idle error listener.
    client.on("error", handleConnectionError);
    // Admission checks after waiting for the lock must see committed inserts
    // from preceding submissions even if the database has another default.
    await client.query(enforceAdmission ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN");
    transactionStarted = true;
    assertConnection();

    if (enforceAdmission) {
      const rejected = await checkProductionAdmission(client, input, assertConnection);
      if (rejected) {
        await client.query("ROLLBACK");
        transactionStarted = false;
        assertConnection();
        return rejected;
      }
    }

    const repository = await upsertRepository(client, input.repository);
    assertConnection();
    const job = await insertQueuedIndexingJob(client, {
      repositoryId: repository.id,
      requestedRef: input.requestedRef,
      commitSha: input.commitSha,
    });
    assertConnection();

    await client.query("COMMIT");
    transactionStarted = false;
    assertConnection();

    return { kind: "created", repository, job };
  } catch (error) {
    activeJobConflict = isActiveJobConflict(error);

    if (client && transactionStarted && !connectionLost) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original safe result; never surface database diagnostics.
        discardClient = true;
      }
    }

    if (activeJobConflict && !connectionLost) {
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
    } finally {
      client?.off("error", handleConnectionError);
    }
  }
}

async function checkProductionAdmission(
  client: Pick<PoolClient, "query">,
  input: CreateRepositoryIndexingJobInput,
  assertConnection: () => void,
): Promise<Extract<CreateRepositoryIndexingJobResult, {
  kind: "already_active" | "already_indexed" | "capacity_reached" | "storage_full";
}> | null> {
  // This lock serializes all application production submissions. The indexing
  // worker has a different lock and only progresses existing jobs.
  await client.query("SELECT set_config('statement_timeout', '2000', true), set_config('lock_timeout', '1000', true)");
  assertConnection();
  await client.query("SELECT pg_advisory_xact_lock($1::integer, $2::integer)",
    [PRODUCTION_ADMISSION_LOCK.namespace, PRODUCTION_ADMISSION_LOCK.id]);
  assertConnection();
  const result = await client.query<{
    alreadyActive: boolean;
    alreadyIndexed: boolean;
    retainedJobs: number;
    activeJobs: number;
  }>(
    `SELECT EXISTS (
        SELECT 1 FROM indexing_jobs j JOIN repositories r ON r.id = j.repository_id
        WHERE r.github_repo_id = $1 AND j.status IN ('queued', 'running')
      ) AS "alreadyActive",
      EXISTS (
        SELECT 1 FROM indexing_jobs j JOIN repositories r ON r.id = j.repository_id
        WHERE r.github_repo_id = $1 AND j.status = 'succeeded'
          AND lower(j.commit_sha) = lower($2::text)
      ) AS "alreadyIndexed",
      (SELECT count(*)::integer FROM
        (SELECT 1 FROM indexing_jobs LIMIT $3) AS retained) AS "retainedJobs",
      (SELECT count(*)::integer FROM
        (SELECT 1 FROM indexing_jobs WHERE status IN ('queued', 'running') LIMIT $4) AS active) AS "activeJobs"`,
    [String(input.repository.githubRepoId), input.commitSha,
      PRODUCTION_INDEXING_LIMITS.retainedJobs, PRODUCTION_INDEXING_LIMITS.activeJobs],
  );
  assertConnection();
  const row = result.rows[0];
  if (!row || typeof row.alreadyActive !== "boolean" || typeof row.alreadyIndexed !== "boolean" ||
    !Number.isSafeInteger(row.retainedJobs) || row.retainedJobs < 0 ||
    !Number.isSafeInteger(row.activeJobs) || row.activeJobs < 0) {
    throw new Error("Invalid admission result.");
  }
  if (row.alreadyActive) return { kind: "already_active" };
  if (row.alreadyIndexed) return { kind: "already_indexed" };
  if (row.retainedJobs >= PRODUCTION_INDEXING_LIMITS.retainedJobs) return { kind: "storage_full" };
  if (row.activeJobs >= PRODUCTION_INDEXING_LIMITS.activeJobs) return { kind: "capacity_reached" };
  return null;
}

function isActiveJobConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;

  const postgresError = error as { code?: unknown; constraint?: unknown };
  return (
    postgresError.code === "23505" &&
    postgresError.constraint === ACTIVE_JOB_CONSTRAINT
  );
}
