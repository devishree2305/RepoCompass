import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { getPool } from "../db/pool";
import { classifyStartupFailure, reportStartupFailure } from "../db/startup-diagnostics";
import { isSafeRelativePosixPath, type RepositoryFileType } from "./file-selection";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const FILE_TYPES = new Set<RepositoryFileType>(["source", "config", "documentation", "other"]);

export interface ClaimedIndexingJob {
  id: string;
  repositoryId: string;
  requestedRef: string | null;
  commitSha: string | null;
  status: "running";
  filesTotal: number | null;
  filesProcessed: number;
}

export interface IndexingFileBatchItem {
  path: string;
  extension: string | null;
  fileType: RepositoryFileType;
  language: string | null;
  sizeBytes: number;
  isEntryPoint: boolean;
  content: string | null;
  contentSha256: string | null;
}

export type IndexingFailureCode =
  | "worker_interrupted"
  | "github_rate_limited"
  | "github_timeout"
  | "github_unavailable"
  | "repository_too_large"
  | "invalid_repository_tree"
  | "file_persistence_failed"
  | "indexing_timeout"
  | "unknown_error";

export type ClaimIndexingJobResult =
  | { kind: "claimed"; job: ClaimedIndexingJob }
  | { kind: "empty" }
  | { kind: "database_failure" };

export type LifecycleMutationResult =
  | { kind: "updated" }
  | { kind: "not_found" }
  | { kind: "invalid_transition" }
  | { kind: "progress_not_initialized" }
  | { kind: "progress_conflict" }
  | { kind: "invalid_input" }
  | { kind: "database_failure" };

export type PersistFileBatchResult =
  | { kind: "updated"; filesInserted: number; filesProcessed: number }
  | Exclude<LifecycleMutationResult, { kind: "updated" }>;

export type RecoverInterruptedJobsResult =
  | { kind: "recovered"; jobsFailed: number }
  | { kind: "worker_lock_not_held" }
  | { kind: "database_failure" };

interface IndexingJobStateRow {
  status: "queued" | "running" | "succeeded" | "failed";
  started: boolean;
  filesTotal: number | null;
  filesProcessed: number;
}

type ClaimedIndexingJobRow = ClaimedIndexingJob;

interface UpdatedJobRow {
  id: string;
  filesProcessed: number;
}

interface TransactionSuccess<T> {
  ok: true;
  value: T;
}

interface TransactionFailure {
  ok: false;
}

type TransactionResult<T> = TransactionSuccess<T> | TransactionFailure;

export interface IndexingLifecycleConnection {
  pool?: Pick<Pool, "connect">;
  /** Reuse the worker's lock-owning session so its writes cannot outlive the lock. */
  client?: PoolClient;
}

class ExpectedTransactionAbort extends Error {
  constructor(readonly value: unknown) {
    super("The transaction should be rolled back without exposing database details.");
  }
}

/** Atomically moves the oldest queued job to running; competing claimers skip its row lock. */
export async function claimNextQueuedIndexingJob(
  options: IndexingLifecycleConnection = {},
): Promise<ClaimIndexingJobResult> {
  const transaction = await withTransaction(options.pool, async (client) => {
    const result = await client.query<ClaimedIndexingJobRow>(
      `
        WITH next_job AS (
          SELECT id
          FROM indexing_jobs
          WHERE status = 'queued'
          ORDER BY created_at ASC, id ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        UPDATE indexing_jobs AS job
        SET status = 'running',
            started_at = now(),
            finished_at = NULL,
            error_code = NULL,
            error_message = NULL
        FROM next_job
        WHERE job.id = next_job.id
          AND job.status = 'queued'
        RETURNING
          job.id,
          job.repository_id AS "repositoryId",
          job.requested_ref AS "requestedRef",
          job.commit_sha AS "commitSha",
          job.status,
          job.files_total AS "filesTotal",
          job.files_processed AS "filesProcessed"
      `,
    );

    const job = result.rows[0];
    return job ? ({ kind: "claimed", job } as const) : ({ kind: "empty" } as const);
  }, options.client);

  return transaction.ok ? transaction.value : { kind: "database_failure" };
}

/** Sets the number of selected blobs once for a running job. */
export async function setIndexingJobFileTotal(
  jobId: string,
  filesTotal: number,
  options: IndexingLifecycleConnection = {},
): Promise<LifecycleMutationResult> {
  if (!isValidJobId(jobId) || !isNonNegativeSafeInteger(filesTotal)) {
    return { kind: "invalid_input" };
  }

  const transaction = await withTransaction(options.pool, async (client) => {
    const state = await lockJobState(client, jobId);
    if (!state) return { kind: "not_found" } as const;
    if (state.status !== "running" || !state.started) {
      return { kind: "invalid_transition" } as const;
    }
    if (
      state.filesProcessed > filesTotal ||
      (state.filesTotal !== null && state.filesTotal !== filesTotal)
    ) {
      return { kind: "progress_conflict" } as const;
    }

    const result = await client.query(
      `
        UPDATE indexing_jobs
        SET files_total = $2
        WHERE id = $1
          AND status = 'running'
          AND files_processed <= $2
      `,
      [jobId, filesTotal],
    );
    return result.rowCount === 1
      ? ({ kind: "updated" } as const)
      : ({ kind: "progress_conflict" } as const);
  }, options.client);

  return transaction.ok ? transaction.value : { kind: "database_failure" };
}

/** Inserts a file batch and advances progress in the same transaction. */
export async function persistIndexingFileBatch(
  jobId: string,
  files: readonly IndexingFileBatchItem[],
  processedCount: number,
  options: IndexingLifecycleConnection = {},
): Promise<PersistFileBatchResult> {
  if (
    !isValidJobId(jobId) ||
    !isNonNegativeSafeInteger(processedCount) ||
    processedCount === 0 ||
    processedCount < files.length ||
    !files.every(isValidFileBatchItem) ||
    new Set(files.map((file) => file.path)).size !== files.length
  ) {
    return { kind: "invalid_input" };
  }

  const transaction = await withTransaction(options.pool, async (client) => {
    const state = await lockJobState(client, jobId);
    if (!state) return { kind: "not_found" } as const;
    if (state.status !== "running" || !state.started) {
      return { kind: "invalid_transition" } as const;
    }
    if (state.filesTotal === null) return { kind: "progress_not_initialized" } as const;
    if (state.filesProcessed + processedCount > state.filesTotal) {
      return { kind: "progress_conflict" } as const;
    }

    let filesInserted = 0;
    if (files.length > 0) {
      const values: unknown[] = [];
      const rows = files.map((file) => {
        const offset = values.length;
        values.push(
          randomUUID(),
          jobId,
          file.path,
          file.extension,
          file.fileType,
          file.language,
          file.sizeBytes,
          file.isEntryPoint,
          file.content,
          file.contentSha256,
        );
        return `(${Array.from({ length: 10 }, (_, index) => `$${offset + index + 1}`).join(", ")})`;
      });

      const insert = await client.query(
        `
          INSERT INTO repository_files (
            id,
            indexing_job_id,
            path,
            extension,
            file_type,
            language,
            size_bytes,
            is_entry_point,
            content,
            content_sha256
          )
          VALUES ${rows.join(", ")}
        `,
        values,
      );
      filesInserted = insert.rowCount ?? 0;
      if (filesInserted !== files.length) {
        throw new Error("File batch insert count was inconsistent.");
      }
    }

    const progress = await client.query<UpdatedJobRow>(
      `
        UPDATE indexing_jobs
        SET files_processed = files_processed + $2
        WHERE id = $1
          AND status = 'running'
          AND files_total IS NOT NULL
          AND files_processed + $2 <= files_total
        RETURNING id, files_processed AS "filesProcessed"
      `,
      [jobId, processedCount],
    );
    const updated = progress.rows[0];
    if (!updated) throw new ExpectedTransactionAbort({ kind: "progress_conflict" as const });

    return {
      kind: "updated",
      filesInserted,
      filesProcessed: updated.filesProcessed,
    } as const;
  }, options.client);

  return transaction.ok ? transaction.value : { kind: "database_failure" };
}

/** Completes a job only after every selected file has been accounted for. */
export async function completeIndexingJob(
  jobId: string,
  options: IndexingLifecycleConnection = {},
): Promise<LifecycleMutationResult> {
  if (!isValidJobId(jobId)) return { kind: "invalid_input" };

  const transaction = await withTransaction(options.pool, async (client) => {
    const state = await lockJobState(client, jobId);
    if (!state) return { kind: "not_found" } as const;
    if (state.status !== "running" || !state.started) {
      return { kind: "invalid_transition" } as const;
    }
    if (state.filesTotal === null || state.filesProcessed !== state.filesTotal) {
      return { kind: "progress_conflict" } as const;
    }

    const result = await client.query(
      `
        UPDATE indexing_jobs
        SET status = 'succeeded',
            finished_at = now(),
            error_code = NULL,
            error_message = NULL
        WHERE id = $1
          AND status = 'running'
          AND started_at IS NOT NULL
          AND files_total = files_processed
      `,
      [jobId],
    );
    return result.rowCount === 1
      ? ({ kind: "updated" } as const)
      : ({ kind: "progress_conflict" } as const);
  }, options.client);

  return transaction.ok ? transaction.value : { kind: "database_failure" };
}

/** Marks only a running job failed and stores a fixed, safe message for the code. */
export async function failIndexingJob(
  jobId: string,
  failureCode: unknown,
  options: IndexingLifecycleConnection = {},
): Promise<LifecycleMutationResult> {
  if (!isValidJobId(jobId)) return { kind: "invalid_input" };
  const safeFailure = sanitizeFailureCode(failureCode);

  const transaction = await withTransaction(options.pool, async (client) => {
    const state = await lockJobState(client, jobId);
    if (!state) return { kind: "not_found" } as const;
    if (state.status !== "running" || !state.started) {
      return { kind: "invalid_transition" } as const;
    }

    const result = await client.query(
      `
        UPDATE indexing_jobs
        SET status = 'failed',
            finished_at = now(),
            error_code = $2,
            error_message = $3
        WHERE id = $1
          AND status = 'running'
          AND started_at IS NOT NULL
      `,
      [jobId, safeFailure.code, safeFailure.message],
    );
    return result.rowCount === 1
      ? ({ kind: "updated" } as const)
      : ({ kind: "invalid_transition" } as const);
  }, options.client);

  return transaction.ok ? transaction.value : { kind: "database_failure" };
}

/**
 * Recovery requires the caller's already-acquired advisory-lock session. The
 * update runs on that same PostgreSQL session so the lock remains authoritative.
 */
export interface AcquiredWorkerLockSession {
  client: Pick<PoolClient, "query">;
  assertHeld(): Promise<boolean>;
}

export async function recoverInterruptedRunningJobs(
  lockSession: AcquiredWorkerLockSession,
): Promise<RecoverInterruptedJobsResult> {
  let held: boolean;
  try {
    held = await lockSession.assertHeld();
  } catch (error) {
    reportStartupFailure("lock_verification", classifyStartupFailure(error));
    return { kind: "worker_lock_not_held" };
  }
  if (!held) {
    reportStartupFailure("lock_verification", "lock_not_held");
    return { kind: "worker_lock_not_held" };
  }

  try {
    const result = await lockSession.client.query(
      `
        UPDATE indexing_jobs
        SET status = 'failed',
            finished_at = now(),
            error_code = $1,
            error_message = $2
        WHERE status = 'running'
      `,
      ["worker_interrupted", SAFE_FAILURE_MESSAGES.worker_interrupted],
    );
    return { kind: "recovered", jobsFailed: result.rowCount ?? 0 };
  } catch (error) {
    reportStartupFailure("indexing_recovery", classifyStartupFailure(error));
    return { kind: "database_failure" };
  }
}

export function sanitizeFailureCode(value: unknown): {
  code: IndexingFailureCode;
  message: string;
} {
  const code = isIndexingFailureCode(value) ? value : "unknown_error";
  return { code, message: SAFE_FAILURE_MESSAGES[code] };
}

const SAFE_FAILURE_MESSAGES: Record<IndexingFailureCode, string> = {
  worker_interrupted: "Indexing was interrupted and requires a new indexing attempt.",
  github_rate_limited: "GitHub rate limited the indexing request.",
  github_timeout: "A GitHub request timed out during indexing.",
  github_unavailable: "GitHub could not provide the requested repository data.",
  repository_too_large: "The repository exceeds the supported indexing limits.",
  invalid_repository_tree: "GitHub returned repository tree data that could not be used.",
  file_persistence_failed: "Repository file data could not be saved.",
  indexing_timeout: "Indexing exceeded the allowed processing time.",
  unknown_error: "Indexing failed due to an unexpected error.",
};

async function lockJobState(
  client: Pick<PoolClient, "query">,
  jobId: string,
): Promise<IndexingJobStateRow | undefined> {
  const result = await client.query<IndexingJobStateRow>(
    `
      SELECT
        status,
        started_at IS NOT NULL AS started,
        files_total AS "filesTotal",
        files_processed AS "filesProcessed"
      FROM indexing_jobs
      WHERE id = $1
      FOR UPDATE
    `,
    [jobId],
  );
  return result.rows[0];
}

function isValidFileBatchItem(file: IndexingFileBatchItem): boolean {
  if (
    !isSafeRelativePosixPath(file.path) ||
    (file.extension !== null && (file.extension !== file.extension.toLowerCase() || !file.extension.startsWith("."))) ||
    !FILE_TYPES.has(file.fileType) ||
    (file.language !== null && typeof file.language !== "string") ||
    !isNonNegativeSafeInteger(file.sizeBytes) ||
    typeof file.isEntryPoint !== "boolean" ||
    (file.content !== null && typeof file.content !== "string") ||
    (file.contentSha256 !== null && !SHA256_PATTERN.test(file.contentSha256)) ||
    (file.content === null) !== (file.contentSha256 === null)
  ) {
    return false;
  }

  if (file.content === null) return true;
  const bytes = Buffer.from(file.content, "utf8");
  return (
    bytes.byteLength === file.sizeBytes &&
    createHash("sha256").update(bytes).digest("hex") === file.contentSha256
  );
}

function isValidJobId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isIndexingFailureCode(value: unknown): value is IndexingFailureCode {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(SAFE_FAILURE_MESSAGES, value)
  );
}

async function withTransaction<T>(
  pool: Pick<Pool, "connect"> | undefined,
  action: (client: PoolClient) => Promise<T>,
  existingClient?: PoolClient,
): Promise<TransactionResult<T>> {
  let client: PoolClient | undefined;
  let ownsClient = false;
  let beginAttempted = false;
  let transactionStarted = false;
  let discardClient = false;

  try {
    client = existingClient ?? await (pool ?? getPool()).connect();
    ownsClient = existingClient === undefined;
    beginAttempted = true;
    await client.query("BEGIN");
    transactionStarted = true;
    const value = await action(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return { ok: true, value };
  } catch (error) {
    let rollbackFailed = false;
    if (existingClient && beginAttempted && !transactionStarted) {
      discardClient = true;
    }
    if (client && transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discardClient = true;
        rollbackFailed = true;
      }
    }
    if (error instanceof ExpectedTransactionAbort && !rollbackFailed) {
      return { ok: true, value: error.value as T };
    }
    return { ok: false };
  } finally {
    try {
      if (client && (discardClient || ownsClient)) {
        if (discardClient) client.release(true);
        else client.release();
      }
    } catch {
      // Do not surface connection cleanup errors to callers.
    }
  }
}
