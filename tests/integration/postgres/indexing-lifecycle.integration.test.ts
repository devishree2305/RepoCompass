import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { assertDedicatedIntegrationDatabaseUrl } from "../../../src/lib/db/integration-test-database";
import {
  claimNextQueuedIndexingJob,
  completeIndexingJob,
  failIndexingJob,
  persistIndexingFileBatch,
  recoverInterruptedRunningJobs,
  setIndexingJobFileTotal,
  type IndexingFileBatchItem,
} from "../../../src/lib/indexing/lifecycle";
import { acquireIndexingWorkerLock } from "../../../src/lib/indexing/worker-lock";
import { findActiveIndexingJobByGitHubId, getIndexingJobById, listRepositoryIndexingJobsPage } from "../../../src/lib/indexing/queries";
import { getRepositoryById, listRepositoriesPage } from "../../../src/lib/repositories/queries";

const connectionString = assertDedicatedIntegrationDatabaseUrl(
  process.env.REPOCOMPASS_TEST_DATABASE_URL,
);
const expectedDatabase = "repocompass_test";

let pool: Pool | undefined;
const repositoryIds: string[] = [];

beforeAll(async () => {
  pool = new Pool({ connectionString, max: 5, connectionTimeoutMillis: 3_000 });
  const identity = await pool.query<{ database: string }>("SELECT current_database() AS database");
  if (identity.rows[0]?.database !== expectedDatabase) {
    throw new Error("The integration connection did not reach the dedicated test database.");
  }

  const schema = await pool.query<{ present: boolean }>(
    `SELECT to_regclass('public.repositories') IS NOT NULL
      AND to_regclass('public.indexing_jobs') IS NOT NULL
      AND to_regclass('public.repository_files') IS NOT NULL AS present`,
  );
  if (schema.rows[0]?.present !== true) {
    throw new Error("Apply the reviewed initial migration to repocompass_test before integration tests.");
  }
});

afterEach(async () => {
  if (pool && repositoryIds.length > 0) {
    await pool.query("DELETE FROM repositories WHERE id = ANY($1::uuid[])", [repositoryIds.splice(0)]);
  }
});

afterAll(async () => {
  await pool?.end();
  pool = undefined;
});

function db(): Pool {
  if (!pool) throw new Error("Integration database setup did not complete.");
  return pool;
}

async function createRepository(): Promise<string> {
  const id = randomUUID();
  const suffix = id.replaceAll("-", "").slice(0, 12);
  const owner = `integration-${suffix}`;
  const name = `fixture-${suffix}`;
  const githubRepoId = `${String(Date.now()).slice(-9)}${String(Math.floor(Math.random() * 10_000)).padStart(4, "0")}`;
  await db().query(
    `INSERT INTO repositories (id, github_repo_id, owner, name, canonical_full_name)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, githubRepoId, owner, name, `${owner}/${name}`],
  );
  repositoryIds.push(id);
  return id;
}

async function createJob(
  repositoryId: string,
  options: {
    status?: "queued" | "running" | "succeeded" | "failed";
    filesTotal?: number | null;
    filesProcessed?: number;
    createdAt?: string;
    finishedAt?: string | null;
  } = {},
): Promise<string> {
  const id = randomUUID();
  const status = options.status ?? "queued";
  const startedAt = status === "queued" ? null : new Date().toISOString();
  const finishedAt = options.finishedAt ?? (status === "succeeded" || status === "failed" ? new Date().toISOString() : null);
  await db().query(
    `INSERT INTO indexing_jobs (
       id, repository_id, status, requested_ref, commit_sha, files_total,
       files_processed, created_at, started_at, finished_at
     ) VALUES ($1, $2, $3, 'main', $4, $5, $6, COALESCE($7::timestamptz, now()), $8, $9)`,
    [
      id,
      repositoryId,
      status,
      "a".repeat(40),
      options.filesTotal ?? null,
      options.filesProcessed ?? 0,
      options.createdAt ?? null,
      startedAt,
      finishedAt,
    ],
  );
  return id;
}

function file(path: string, content: string): IndexingFileBatchItem {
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

describe("PostgreSQL indexing lifecycle integration", () => {
  it("enforces the advisory lock across dedicated sessions and releases it cleanly", async () => {
    const first = await acquireIndexingWorkerLock(db());
    expect(first.kind).toBe("acquired");
    if (first.kind !== "acquired") return;

    try {
      expect(await first.lock.session.assertHeld()).toBe(true);
      await expect(acquireIndexingWorkerLock(db())).resolves.toEqual({ kind: "already_running" });
    } finally {
      await first.lock.release();
    }

    const afterRelease = await acquireIndexingWorkerLock(db());
    expect(afterRelease.kind).toBe("acquired");
    if (afterRelease.kind === "acquired") await afterRelease.lock.release();
  });

  it("skips a row locked by another transaction and gives concurrent claimers distinct jobs", async () => {
    const firstRepository = await createRepository();
    const secondRepository = await createRepository();
    const oldestJob = await createJob(firstRepository, { createdAt: "2020-01-01T00:00:00Z" });
    const nextJob = await createJob(secondRepository, { createdAt: "2020-01-02T00:00:00Z" });
    const holder = await db().connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM indexing_jobs WHERE id = $1 FOR UPDATE", [oldestJob]);
      const skipped = await claimNextQueuedIndexingJob({ pool: db() });
      expect(skipped).toMatchObject({ kind: "claimed", job: { id: nextJob } });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }

    const oldestClaim = await claimNextQueuedIndexingJob({ pool: db() });
    expect(oldestClaim).toMatchObject({ kind: "claimed", job: { id: oldestJob } });

    const thirdRepository = await createRepository();
    const fourthRepository = await createRepository();
    const thirdJob = await createJob(thirdRepository);
    const fourthJob = await createJob(fourthRepository);
    const claims = await Promise.all([
      claimNextQueuedIndexingJob({ pool: db() }),
      claimNextQueuedIndexingJob({ pool: db() }),
    ]);
    const claimedIds = claims.flatMap((claim) => claim.kind === "claimed" ? [claim.job.id] : []);
    expect(claimedIds).toHaveLength(2);
    expect(new Set(claimedIds)).toEqual(new Set([thirdJob, fourthJob]));
  });

  it("rolls file insertion back when a unique path conflict occurs", async () => {
    const repositoryId = await createRepository();
    const jobId = await createJob(repositoryId, { status: "running", filesTotal: 1 });
    await db().query(
      `INSERT INTO repository_files (id, indexing_job_id, path, extension, file_type, size_bytes)
       VALUES ($1, $2, $3, '.ts', 'source', 0)`,
      [randomUUID(), jobId, "src/duplicate.ts"],
    );

    await expect(persistIndexingFileBatch(jobId, [file("src/duplicate.ts", "export const x = 1;")], 1, { pool: db() }))
      .resolves.toEqual({ kind: "database_failure" });

    const state = await db().query<{ files_processed: number; file_count: string }>(
      `SELECT j.files_processed,
              (SELECT count(*) FROM repository_files f WHERE f.indexing_job_id = j.id) AS file_count
       FROM indexing_jobs j WHERE j.id = $1`,
      [jobId],
    );
    expect(state.rows[0]).toEqual({ files_processed: 0, file_count: "1" });
  });

  it("enforces running-to-success transitions and consistent progress", async () => {
    const repositoryId = await createRepository();
    const jobId = await createJob(repositoryId);
    const claimed = await claimNextQueuedIndexingJob({ pool: db() });
    expect(claimed).toMatchObject({ kind: "claimed", job: { id: jobId, status: "running" } });
    expect(await setIndexingJobFileTotal(jobId, 1, { pool: db() })).toEqual({ kind: "updated" });
    expect(await persistIndexingFileBatch(jobId, [file("src/index.ts", "export const ok = true;")], 1, { pool: db() }))
      .toMatchObject({ kind: "updated", filesProcessed: 1 });
    expect(await completeIndexingJob(jobId, { pool: db() })).toEqual({ kind: "updated" });
    expect(await failIndexingJob(jobId, "unknown_error", { pool: db() })).toEqual({ kind: "invalid_transition" });

    const timestamps = await db().query<{ status: string; started_at: Date | null; finished_at: Date | null }>(
      "SELECT status, started_at, finished_at FROM indexing_jobs WHERE id = $1",
      [jobId],
    );
    expect(timestamps.rows[0]?.status).toBe("succeeded");
    expect(timestamps.rows[0]?.started_at).toBeInstanceOf(Date);
    expect(timestamps.rows[0]?.finished_at).toBeInstanceOf(Date);
  });

  it("recovers running jobs only on the acquired worker-lock session", async () => {
    const repositoryId = await createRepository();
    const jobId = await createJob(repositoryId, { status: "running", filesTotal: 2, filesProcessed: 1 });
    const lock = await acquireIndexingWorkerLock(db());
    expect(lock.kind).toBe("acquired");
    if (lock.kind !== "acquired") return;

    try {
      await expect(recoverInterruptedRunningJobs(lock.lock.session)).resolves.toEqual({ kind: "recovered", jobsFailed: 1 });
      const state = await db().query<{ status: string; error_code: string; finished_at: Date | null }>(
        "SELECT status, error_code, finished_at FROM indexing_jobs WHERE id = $1",
        [jobId],
      );
      expect(state.rows[0]).toMatchObject({ status: "failed", error_code: "worker_interrupted" });
      expect(state.rows[0]?.finished_at).toBeInstanceOf(Date);
    } finally {
      await lock.lock.release();
    }
  });

  it("keeps the previous successful snapshot active after a newer job fails", async () => {
    const repositoryId = await createRepository();
    const olderSuccess = await createJob(repositoryId, {
      status: "succeeded",
      filesTotal: 1,
      filesProcessed: 1,
      finishedAt: "2024-01-01T00:00:00Z",
    });
    const oldContent = "export const snapshot = 'previous';";
    const oldFile = file("src/index.ts", oldContent);
    await db().query(
      `INSERT INTO repository_files (
         id, indexing_job_id, path, extension, file_type, language, size_bytes,
         is_entry_point, content, content_sha256
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [randomUUID(), olderSuccess, oldFile.path, oldFile.extension, oldFile.fileType, oldFile.language,
        oldFile.sizeBytes, oldFile.isEntryPoint, oldFile.content, oldFile.contentSha256],
    );
    const newerFailed = await createJob(repositoryId, { status: "running", filesTotal: 1 });
    await persistIndexingFileBatch(newerFailed, [file("src/partial.ts", "export const partial = true;")], 1, { pool: db() });
    expect(await failIndexingJob(newerFailed, "github_unavailable", { pool: db() })).toEqual({ kind: "updated" });

    const active = await db().query<{ indexing_job_id: string; content: string }>(
      `SELECT f.indexing_job_id, f.content
       FROM repository_files f
       JOIN indexing_jobs j ON j.id = f.indexing_job_id
       WHERE j.repository_id = $1 AND j.status = 'succeeded'
       ORDER BY j.finished_at DESC, j.id DESC
       LIMIT 1`,
      [repositoryId],
    );
    expect(active.rows[0]).toEqual({ indexing_job_id: olderSuccess, content: oldContent });

    const partial = await db().query<{ status: string; file_count: string }>(
      `SELECT j.status,
              (SELECT count(*) FROM repository_files f WHERE f.indexing_job_id = j.id) AS file_count
       FROM indexing_jobs j WHERE j.id = $1`,
      [newerFailed],
    );
    expect(partial.rows[0]).toEqual({ status: "failed", file_count: "1" });
  });

  it("paginates repositories and job history across identical microsecond timestamps", async () => {
    const firstRepository = await createRepository();
    const secondRepository = await createRepository();
    const exactTime = "9998-01-02T03:04:05.123456Z";
    await db().query("UPDATE repositories SET created_at = $1::timestamptz WHERE id = ANY($2::uuid[])", [exactTime, [firstRepository, secondRepository]]);

    const firstPage = await listRepositoriesPage({ limit: 1, cursor: null }, db());
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.nextCursor).toBeTruthy();
    const secondPage = await listRepositoriesPage({ limit: 1, cursor: (await import("../../../src/lib/api/pagination")).decodeCursor(firstPage.nextCursor!) }, db());
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.items[0].id).not.toBe(firstPage.items[0].id);
    expect(secondPage.nextCursor).toBeNull();

    const jobA = await createJob(firstRepository, { status: "failed", createdAt: exactTime });
    const jobB = await createJob(firstRepository, { status: "failed", createdAt: exactTime });
    const jobsPage = await listRepositoryIndexingJobsPage({ repositoryId: firstRepository, limit: 1, cursor: null }, db());
    expect(jobsPage.items).toHaveLength(1);
    const pagination = await import("../../../src/lib/api/pagination");
    const nextJobs = await listRepositoryIndexingJobsPage({ repositoryId: firstRepository, limit: 1, cursor: pagination.decodeCursor(jobsPage.nextCursor!) }, db());
    expect(new Set([jobsPage.items[0].id, nextJobs.items[0].id])).toEqual(new Set([jobA, jobB]));
  });

  it("exposes active job lookup and preserves successful snapshot visibility during a newer attempt", async () => {
    const repositoryId = await createRepository();
    const olderSuccess = await createJob(repositoryId, {
      status: "succeeded", filesTotal: 0, filesProcessed: 0, finishedAt: "2024-01-01T00:00:00Z",
    });
    const activeJob = await createJob(repositoryId, { status: "queued" });
    const githubIdResult = await db().query<{ github_repo_id: string }>(
      "SELECT github_repo_id::text FROM repositories WHERE id = $1", [repositoryId],
    );
    const githubId = Number(githubIdResult.rows[0]?.github_repo_id);
    expect(await findActiveIndexingJobByGitHubId(githubId, { pool: db() })).toMatchObject({ id: activeJob, repositoryId, status: "queued" });
    expect(await getIndexingJobById(activeJob, db())).toMatchObject({ id: activeJob, filesTotal: null, progressPercent: null });
    expect(await getRepositoryById(repositoryId, db())).toMatchObject({
      activeJob: { id: activeJob, status: "queued", progressPercent: null },
      latestSuccessfulSnapshot: { jobId: olderSuccess, fileCount: 0 },
    });
  });
});
