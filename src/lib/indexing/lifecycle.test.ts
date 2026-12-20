import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  claimNextQueuedIndexingJob,
  completeIndexingJob,
  failIndexingJob,
  persistIndexingFileBatch,
  recoverInterruptedRunningJobs,
  sanitizeFailureCode,
  setIndexingJobFileTotal,
  type AcquiredWorkerLockSession,
  type ClaimedIndexingJob,
  type IndexingFileBatchItem,
} from "./lifecycle";

const jobId = "9be2fc31-3bf1-4333-9b8f-1b343b9c21e3";
const repositoryId = "e7c3f202-566b-4f6d-a360-e452ea408862";

const runningState = {
  status: "running" as const,
  started: true,
  filesTotal: 2,
  filesProcessed: 0,
};

interface MockJobState {
  status: "queued" | "running" | "succeeded" | "failed";
  started: boolean;
  filesTotal: number | null;
  filesProcessed: number;
}

function file(path = "src/index.ts", content = "export const ready = true;"): IndexingFileBatchItem {
  const bytes = Buffer.from(content, "utf8");
  return {
    path,
    extension: ".ts",
    fileType: "source",
    language: "TypeScript",
    sizeBytes: bytes.byteLength,
    isEntryPoint: false,
    content,
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function createMockPool(options: {
  state?: MockJobState;
  claimedJob?: ClaimedIndexingJob | null;
  failWhenSqlContains?: string;
  failRollback?: boolean;
  failProgressUpdate?: boolean;
  updateRowCount?: number;
} = {}) {
  const calls: { sql: string; values?: unknown[] }[] = [];
  const state = options.state ?? runningState;
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      const normalized = sql.trim().replace(/\s+/g, " ");

      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        if (normalized === "ROLLBACK" && options.failRollback) throw new Error("rollback details");
        return { rows: [], rowCount: 0 };
      }
      if (options.failWhenSqlContains && normalized.includes(options.failWhenSqlContains)) {
        throw new Error("private database detail and connection string");
      }
      if (normalized.includes("WITH next_job AS")) {
        return { rows: options.claimedJob ? [options.claimedJob] : [], rowCount: options.claimedJob ? 1 : 0 };
      }
      if (normalized.startsWith("SELECT") && normalized.includes("FROM indexing_jobs") && normalized.includes("FOR UPDATE")) {
        return { rows: [{ ...state }], rowCount: 1 };
      }
      if (normalized.startsWith("INSERT INTO repository_files")) {
        const inserted = (values?.length ?? 0) / 10;
        return { rows: [], rowCount: inserted };
      }
      if (normalized.includes("SET files_total = $2")) {
        return { rows: [], rowCount: options.updateRowCount ?? 1 };
      }
      if (normalized.includes("SET files_processed = files_processed + $2")) {
        if (options.failProgressUpdate) return { rows: [], rowCount: 0 };
        return {
          rows: [{ id: jobId, filesProcessed: state.filesProcessed + Number(values?.[1]) }],
          rowCount: 1,
        };
      }
      if (normalized.startsWith("UPDATE indexing_jobs")) {
        return { rows: [], rowCount: options.updateRowCount ?? 1 };
      }
      throw new Error(`Unexpected SQL: ${normalized}`);
    }),
    release: vi.fn(),
  };
  const pool = { connect: vi.fn().mockResolvedValue(client) };
  return { calls, client, pool: pool as unknown as Pick<Pool, "connect"> };
}

function statements(calls: { sql: string }[]): string[] {
  return calls.map(({ sql }) => sql.trim());
}

describe("claimNextQueuedIndexingJob", () => {
  it("claims one queued job atomically and sets the running transition timestamps", async () => {
    const job: ClaimedIndexingJob = {
      id: jobId,
      repositoryId,
      requestedRef: "main",
      commitSha: "a".repeat(40),
      status: "running",
      filesTotal: null,
      filesProcessed: 0,
    };
    const mock = createMockPool({ claimedJob: job });

    await expect(claimNextQueuedIndexingJob({ pool: mock.pool })).resolves.toEqual({
      kind: "claimed",
      job,
    });

    const claim = mock.calls.find(({ sql }) => sql.includes("WITH next_job AS"));
    expect(claim?.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(claim?.sql).toContain("LIMIT 1");
    expect(claim?.sql).toContain("WHERE status = 'queued'");
    expect(claim?.sql).toContain("started_at = now()");
    expect(claim?.sql).toContain("finished_at = NULL");
    expect(statements(mock.calls)).toEqual(["BEGIN", claim?.sql.trim(), "COMMIT"]);
    expect(mock.client.release).toHaveBeenCalledOnce();
  });

  it("returns empty without changing any job when the queue has no rows", async () => {
    const mock = createMockPool();
    await expect(claimNextQueuedIndexingJob({ pool: mock.pool })).resolves.toEqual({ kind: "empty" });
    expect(mock.calls.some(({ sql }) => sql.includes("UPDATE indexing_jobs"))).toBe(true);
    expect(statements(mock.calls)).toContain("COMMIT");
  });

  it("uses one skip-locked claim statement so simultaneous claimers cannot select the same row", async () => {
    const first = createMockPool();
    const second = createMockPool();
    await Promise.all([
      claimNextQueuedIndexingJob({ pool: first.pool }),
      claimNextQueuedIndexingJob({ pool: second.pool }),
    ]);

    for (const mock of [first, second]) {
      const claim = mock.calls.find(({ sql }) => sql.includes("WITH next_job AS"));
      expect(claim?.sql).toMatch(/FOR UPDATE\s+SKIP LOCKED/);
      expect(claim?.sql.match(/WITH next_job AS/g)).toHaveLength(1);
    }
  });

  it("rolls back and sanitizes database errors", async () => {
    const mock = createMockPool({ failWhenSqlContains: "WITH next_job AS" });
    await expect(claimNextQueuedIndexingJob({ pool: mock.pool })).resolves.toEqual({ kind: "database_failure" });
    expect(statements(mock.calls)).toContain("ROLLBACK");
    expect(JSON.stringify(await claimNextQueuedIndexingJob({ pool: createMockPool().pool }))).not.toContain(
      "connection string",
    );
  });
});

describe("setIndexingJobFileTotal", () => {
  it("sets a non-negative total for a running job with parameterized SQL", async () => {
    const mock = createMockPool();
    await expect(setIndexingJobFileTotal(jobId, 2, { pool: mock.pool })).resolves.toEqual({ kind: "updated" });
    const update = mock.calls.find(({ sql }) => sql.includes("SET files_total = $2"));
    expect(update?.values).toEqual([jobId, 2]);
    expect(mock.client.release).toHaveBeenCalledOnce();
  });

  it("allows an identical total but rejects a changed total or total below progress", async () => {
    const changed = createMockPool({ state: { ...runningState, filesTotal: 3 } });
    await expect(setIndexingJobFileTotal(jobId, 2, { pool: changed.pool })).resolves.toEqual({
      kind: "progress_conflict",
    });
    expect(changed.calls.some(({ sql }) => sql.includes("SET files_total = $2"))).toBe(false);

    const belowProgress = createMockPool({ state: { ...runningState, filesProcessed: 2 } });
    await expect(setIndexingJobFileTotal(jobId, 1, { pool: belowProgress.pool })).resolves.toEqual({
      kind: "progress_conflict",
    });
  });

  it("rejects non-running states and invalid totals", async () => {
    const terminal = createMockPool({ state: { ...runningState, status: "succeeded" } });
    await expect(setIndexingJobFileTotal(jobId, 2, { pool: terminal.pool })).resolves.toEqual({
      kind: "invalid_transition",
    });
    const invalidInput = createMockPool();
    await expect(setIndexingJobFileTotal(jobId, -1, { pool: invalidInput.pool })).resolves.toEqual({
      kind: "invalid_input",
    });
    expect(invalidInput.pool.connect).not.toHaveBeenCalled();
  });
});

describe("persistIndexingFileBatch", () => {
  it("inserts parameterized file rows and advances progress atomically", async () => {
    const mock = createMockPool();
    const first = file("src/a.ts", "export const a = 1;");
    const second = file("src/b.ts", "export const b = 2;");
    const result = await persistIndexingFileBatch(jobId, [first, second], 2, { pool: mock.pool });

    expect(result).toEqual({ kind: "updated", filesInserted: 2, filesProcessed: 2 });
    const insert = mock.calls.find(({ sql }) => sql.startsWith("\n          INSERT INTO repository_files"));
    expect(insert?.sql).toContain("VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)");
    expect(insert?.values).toContain(first.content);
    expect(insert?.sql).not.toContain(first.content);
    expect(statements(mock.calls).indexOf("COMMIT")).toBeGreaterThan(
      statements(mock.calls).findIndex((statement) => statement.startsWith("INSERT INTO repository_files")),
    );
  });

  it("can advance progress for processed files intentionally excluded from storage", async () => {
    const mock = createMockPool();
    await expect(persistIndexingFileBatch(jobId, [file()], 2, { pool: mock.pool })).resolves.toMatchObject({
      kind: "updated",
      filesInserted: 1,
      filesProcessed: 2,
    });
  });

  it("rejects progress beyond total before inserting a file batch", async () => {
    const mock = createMockPool({ state: { ...runningState, filesTotal: 1 } });
    await expect(persistIndexingFileBatch(jobId, [file()], 2, { pool: mock.pool })).resolves.toEqual({
      kind: "progress_conflict",
    });
    expect(mock.calls.some(({ sql }) => sql.startsWith("\n          INSERT INTO repository_files"))).toBe(false);
    expect(statements(mock.calls)).toContain("COMMIT");
  });

  it("requires an initialized total and a running job", async () => {
    const unsetTotal = createMockPool({ state: { ...runningState, filesTotal: null } });
    await expect(persistIndexingFileBatch(jobId, [file()], 1, { pool: unsetTotal.pool })).resolves.toEqual({
      kind: "progress_not_initialized",
    });
    const failed = createMockPool({ state: { ...runningState, status: "failed" } });
    await expect(persistIndexingFileBatch(jobId, [file()], 1, { pool: failed.pool })).resolves.toEqual({
      kind: "invalid_transition",
    });
  });

  it("rejects duplicate paths, invalid paths, and content/hash/size mismatches before connecting", async () => {
    const mock = createMockPool();
    const duplicate = file();
    await expect(persistIndexingFileBatch(jobId, [duplicate, duplicate], 2, { pool: mock.pool })).resolves.toEqual({
      kind: "invalid_input",
    });
    await expect(
      persistIndexingFileBatch(jobId, [{ ...file(), path: "../escape.ts" }], 1, { pool: mock.pool }),
    ).resolves.toEqual({ kind: "invalid_input" });
    await expect(
      persistIndexingFileBatch(jobId, [{ ...file(), sizeBytes: 1 }], 1, { pool: mock.pool }),
    ).resolves.toEqual({ kind: "invalid_input" });
    expect(mock.pool.connect).not.toHaveBeenCalled();
  });

  it("rolls back the file insert if progress update fails", async () => {
    const mock = createMockPool({ failProgressUpdate: true });
    await expect(persistIndexingFileBatch(jobId, [file()], 1, { pool: mock.pool })).resolves.toEqual({
      kind: "progress_conflict",
    });
    expect(statements(mock.calls)).toContain("ROLLBACK");
    expect(statements(mock.calls)).not.toContain("COMMIT");
    expect(mock.client.release).toHaveBeenCalledOnce();
  });

  it("rolls back on insert errors and discards the connection if rollback also fails", async () => {
    const insertFailure = createMockPool({ failWhenSqlContains: "INSERT INTO repository_files", failRollback: true });
    await expect(persistIndexingFileBatch(jobId, [file()], 1, { pool: insertFailure.pool })).resolves.toEqual({
      kind: "database_failure",
    });
    expect(statements(insertFailure.calls)).toContain("ROLLBACK");
    expect(insertFailure.client.release).toHaveBeenCalledWith(true);
  });
});

describe("completeIndexingJob and failIndexingJob", () => {
  it("succeeds only after all selected files are processed", async () => {
    const completed = createMockPool({ state: { ...runningState, filesProcessed: 2 } });
    await expect(completeIndexingJob(jobId, { pool: completed.pool })).resolves.toEqual({ kind: "updated" });
    const success = completed.calls.find(({ sql }) => sql.includes("SET status = 'succeeded'"));
    expect(success?.sql).toContain("finished_at = now()");
    expect(success?.sql).toContain("files_total = files_processed");
    expect(success?.values).toEqual([jobId]);

    const incomplete = createMockPool({ state: runningState });
    await expect(completeIndexingJob(jobId, { pool: incomplete.pool })).resolves.toEqual({
      kind: "progress_conflict",
    });
    expect(incomplete.calls.some(({ sql }) => sql.includes("SET status = 'succeeded'"))).toBe(false);
  });

  it("does not transition terminal jobs back to succeeded or failed", async () => {
    const completed = createMockPool({ state: { ...runningState, status: "succeeded" } });
    await expect(failIndexingJob(jobId, "unknown_error", { pool: completed.pool })).resolves.toEqual({
      kind: "invalid_transition",
    });
    const failed = createMockPool({ state: { ...runningState, status: "failed" } });
    await expect(completeIndexingJob(jobId, { pool: failed.pool })).resolves.toEqual({
      kind: "invalid_transition",
    });
  });

  it("stores only whitelisted error codes and fixed safe messages", async () => {
    const mock = createMockPool();
    await expect(failIndexingJob(jobId, "github_rate_limited", { pool: mock.pool })).resolves.toEqual({
      kind: "updated",
    });
    const failure = mock.calls.find(({ sql }) => sql.includes("SET status = 'failed'"));
    expect(failure?.values).toEqual([
      jobId,
      "github_rate_limited",
      "GitHub rate limited the indexing request.",
    ]);
    expect(failure?.sql).toContain("finished_at = now()");
    expect(JSON.stringify(failure?.values)).not.toContain("connection string");
    expect(sanitizeFailureCode(new Error("secret database details"))).toEqual({
      code: "unknown_error",
      message: "Indexing failed due to an unexpected error.",
    });
  });

  it("preserves failed-job files and prior successful snapshots", async () => {
    const mock = createMockPool();
    await failIndexingJob(jobId, "file_persistence_failed", { pool: mock.pool });
    const statementsText = statements(mock.calls).join("\n");
    expect(statementsText).toContain("UPDATE indexing_jobs");
    expect(statementsText).not.toMatch(/DELETE\s+FROM\s+(?:repository_files|indexing_jobs)/i);
    expect(statementsText).not.toMatch(/UPDATE\s+(?:repository_files|repositories)/i);
  });
});

describe("recoverInterruptedRunningJobs", () => {
  function createMockLock(options: { held?: boolean; throwOnCheck?: boolean; failQuery?: boolean } = {}) {
    const calls: { sql: string; values?: unknown[] }[] = [];
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (options.failQuery) throw new Error("private lock database detail");
      return { rows: [], rowCount: 3 };
    });
    const session: AcquiredWorkerLockSession = {
      client: { query } as unknown as Pick<PoolClient, "query">,
      assertHeld: options.throwOnCheck
        ? vi.fn().mockRejectedValue(new Error("advisory lock not held"))
        : vi.fn().mockResolvedValue(options.held ?? false),
    };
    return { calls, query, session };
  }

  it("refuses recovery unless the acquired lock session confirms the lock is held", async () => {
    const mock = createMockLock();
    await expect(recoverInterruptedRunningJobs(mock.session)).resolves.toEqual({ kind: "worker_lock_not_held" });
    expect(mock.session.assertHeld).toHaveBeenCalledOnce();
    expect(mock.query).not.toHaveBeenCalled();
  });

  it("fails interrupted jobs on the same lock session and leaves file rows untouched", async () => {
    const mock = createMockLock({ held: true });
    await expect(recoverInterruptedRunningJobs(mock.session)).resolves.toEqual({
      kind: "recovered",
      jobsFailed: 3,
    });
    expect(mock.calls[0].sql).toContain("WHERE status = 'running'");
    expect(mock.calls[0].sql).toContain("finished_at = now()");
    expect(mock.calls[0].values).toEqual([
      "worker_interrupted",
      "Indexing was interrupted and requires a new indexing attempt.",
    ]);
    expect(mock.calls[0].sql).not.toMatch(/DELETE\s+FROM\s+repository_files/i);
  });

  it("sanitizes lock-check and database failures", async () => {
    const lockFailure = createMockLock({ throwOnCheck: true });
    await expect(recoverInterruptedRunningJobs(lockFailure.session)).resolves.toEqual({
      kind: "worker_lock_not_held",
    });
    const queryFailure = createMockLock({ held: true, failQuery: true });
    queryFailure.query.mockRejectedValueOnce(Object.assign(new Error("private SQL detail"), { code: "42P01" }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(recoverInterruptedRunningJobs(queryFailure.session)).resolves.toEqual({ kind: "database_failure" });
      expect(log.mock.calls).toEqual([["RepoCompass worker failure: stage=indexing_recovery reason=schema_mismatch"]]);
    } finally { log.mockRestore(); }
  });
});
