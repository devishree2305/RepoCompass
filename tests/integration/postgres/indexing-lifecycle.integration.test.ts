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
import { decodeFileTreeCursor } from "../../../src/lib/api/file-tree-cursor";
import { getRepositoryFileTreePage } from "../../../src/lib/repositories/file-tree-queries";
import { getRepositoryFileContent, MAX_STORED_CONTENT_BYTES } from "../../../src/lib/repositories/file-content-query";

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

async function moveQueuedJobBeforeExistingJobs(jobId: string): Promise<void> {
  await db().query(
    `UPDATE indexing_jobs AS target
     SET created_at = COALESCE(
       (SELECT MIN(candidate.created_at)
        FROM indexing_jobs AS candidate
        WHERE candidate.status = 'queued' AND candidate.id <> target.id),
       now()
     ) - interval '1 second'
     WHERE target.id = $1 AND target.status = 'queued'`,
    [jobId],
  );
}

async function placeQueuedJobAfter(jobId: string, earlierJobId: string): Promise<void> {
  await db().query(
    `UPDATE indexing_jobs AS target
     SET created_at = (SELECT created_at FROM indexing_jobs WHERE id = $2) + interval '1 microsecond'
     WHERE target.id = $1 AND target.status = 'queued'`,
    [jobId, earlierJobId],
  );
}

async function insertTreeFile(jobId: string, path: string): Promise<void> {
  const extension = path.includes(".") ? `.${path.split(".").pop()}` : null;
  await db().query(
    `INSERT INTO repository_files (
       id, indexing_job_id, path, extension, file_type, language, size_bytes, is_entry_point
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [randomUUID(), jobId, path, extension, "source", "TypeScript", 13, path.endsWith("index.ts")],
  );
}

async function insertContentFile(jobId: string, path: string, content: string | null): Promise<string> {
  const id = randomUUID();
  const bytes = content === null ? null : Buffer.from(content, "utf8");
  await db().query(
    `INSERT INTO repository_files (
       id, indexing_job_id, path, extension, file_type, language, size_bytes,
       is_entry_point, content, content_sha256
     ) VALUES ($1, $2, $3, '.ts', 'source', 'TypeScript', $4, false, $5, $6)`,
    [id, jobId, path, bytes?.byteLength ?? 0, content, bytes ? createHash("sha256").update(bytes).digest("hex") : null],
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

function compareRepositoryKeys(
  left: { timestamp: string; id: string },
  right: { timestamp: string; id: string },
): number {
  return left.timestamp.localeCompare(right.timestamp) || left.id.localeCompare(right.id);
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
    const oldestJob = await createJob(firstRepository);
    await moveQueuedJobBeforeExistingJobs(oldestJob);
    const nextJob = await createJob(secondRepository);
    await placeQueuedJobAfter(nextJob, oldestJob);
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
    await moveQueuedJobBeforeExistingJobs(thirdJob);
    const fourthJob = await createJob(fourthRepository);
    await placeQueuedJobAfter(fourthJob, thirdJob);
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
    await moveQueuedJobBeforeExistingJobs(jobId);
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
    const baselineResult = await db().query<{ id: string; createdAt: string }>(
      `SELECT id,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
       FROM repositories
       ORDER BY created_at DESC, id DESC`,
    );
    const baselineRepositories = baselineResult.rows;
    const firstRepository = await createRepository();
    const secondRepository = await createRepository();
    const fixtureIds = [firstRepository, secondRepository];
    await db().query(
      `WITH latest_existing AS (
         SELECT COALESCE(MAX(created_at), '2000-01-01T00:00:00Z'::timestamptz) + interval '1 microsecond' AS created_at
         FROM repositories
         WHERE id <> ALL($1::uuid[])
       )
       UPDATE repositories
       SET created_at = (SELECT created_at FROM latest_existing)
       WHERE id = ANY($1::uuid[])`,
      [fixtureIds],
    );
    const fixtureTimestamp = await db().query<{ timestamp: string }>(
      `SELECT to_char(MAX(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS timestamp
       FROM repositories WHERE id = ANY($1::uuid[])`,
      [fixtureIds],
    );
    const exactTime = fixtureTimestamp.rows[0]?.timestamp;
    expect(exactTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    const fixtureTime = exactTime!;

    const firstPage = await listRepositoriesPage({ limit: 1, cursor: null }, db());
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.nextCursor).toBeTruthy();
    const pagination = await import("../../../src/lib/api/pagination");
    const firstCursor = pagination.decodeCursor(firstPage.nextCursor!);
    expect(firstCursor?.timestamp).toBe(fixtureTime);
    expect(firstCursor).toEqual({ timestamp: firstPage.items[0]?.createdAt, id: firstPage.items[0]?.id });
    const fixtureRows = fixtureIds.map((id) => ({ id, createdAt: fixtureTime }));
    const expectedRepositoryOrder = [...fixtureRows, ...baselineRepositories]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
    expect(firstPage.items[0]).toMatchObject(expectedRepositoryOrder[0]);
    const secondPage = await listRepositoriesPage({ limit: 1, cursor: firstCursor }, db());
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.items[0]).toMatchObject(expectedRepositoryOrder[1]);
    expect(compareRepositoryKeys(firstCursor!, {
      timestamp: secondPage.items[0]!.createdAt,
      id: secondPage.items[0]!.id,
    })).toBeGreaterThan(0);

    const pagedRepositories = [firstPage.items[0], secondPage.items[0]];
    const seenRepositoryIds = new Set(pagedRepositories.map((repository) => repository.id));
    expect(seenRepositoryIds.size).toBe(pagedRepositories.length);
    let cursorValue = secondPage.nextCursor;
    let cursor = cursorValue ? pagination.decodeCursor(cursorValue) : null;
    expect(cursorValue === null || cursor).toBeTruthy();
    if (cursor) {
      const lastFixture = secondPage.items[0]!;
      expect(cursor).toEqual({ timestamp: lastFixture.createdAt, id: lastFixture.id });
      expect(compareRepositoryKeys(firstCursor!, cursor)).toBeGreaterThan(0);
    }

    let pageCount = 2;
    const maxPageCount = expectedRepositoryOrder.length + 1;
    while (cursor) {
      expect(pageCount).toBeLessThan(maxPageCount);
      const page = await listRepositoriesPage({ limit: 1, cursor }, db());
      expect(page.items).toHaveLength(1);
      const repository = page.items[0]!;
      expect(seenRepositoryIds.has(repository.id)).toBe(false);
      seenRepositoryIds.add(repository.id);
      pagedRepositories.push(repository);
      expect(compareRepositoryKeys(cursor, { timestamp: repository.createdAt, id: repository.id })).toBeGreaterThan(0);

      cursorValue = page.nextCursor;
      cursor = cursorValue ? pagination.decodeCursor(cursorValue) : null;
      expect(cursorValue === null || cursor).toBeTruthy();
      if (cursor) {
        expect(cursor).toEqual({ timestamp: repository.createdAt, id: repository.id });
      }
      pageCount += 1;
    }

    expect(pagedRepositories.map((repository) => repository.id))
      .toEqual(expectedRepositoryOrder.map((repository) => repository.id));
    expect(seenRepositoryIds.size).toBe(expectedRepositoryOrder.length);

    const jobA = await createJob(firstRepository, { status: "failed", createdAt: fixtureTime });
    const jobB = await createJob(firstRepository, { status: "failed", createdAt: fixtureTime });
    const jobsPage = await listRepositoryIndexingJobsPage({ repositoryId: firstRepository, limit: 1, cursor: null }, db());
    expect(jobsPage.items).toHaveLength(1);
    expect(pagination.decodeCursor(jobsPage.nextCursor!)?.timestamp).toBe(fixtureTime);
    const nextJobs = await listRepositoryIndexingJobsPage({ repositoryId: firstRepository, limit: 1, cursor: pagination.decodeCursor(jobsPage.nextCursor!) }, db());
    expect(new Set([jobsPage.items[0].id, nextJobs.items[0].id])).toEqual(new Set([jobA, jobB]));
    expect(nextJobs.nextCursor).toBeNull();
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

  it("derives nested direct children, deduplicates directories, and paginates directories before files deterministically", async () => {
    const repositoryId = await createRepository();
    const jobId = await createJob(repositoryId, { status: "succeeded", filesTotal: 4, filesProcessed: 4 });
    await insertTreeFile(jobId, "src/a.ts");
    await insertTreeFile(jobId, "src/nested/b.ts");
    await insertTreeFile(jobId, "src/nested/deeper/c.ts");
    await insertTreeFile(jobId, "README.md");

    const first = await getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: null, limit: 1, cursor: null }, db());
    expect(first).toMatchObject({ kind: "page", snapshot: { id: jobId }, children: [{ type: "directory", name: "src", path: "src" }] });
    if (first.kind !== "page" || !first.nextCursor) return;

    const cursor = decodeFileTreeCursor(first.nextCursor, { repositoryId, snapshotId: jobId, path: "" });
    expect(cursor).not.toBeNull();
    const second = await getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: jobId, limit: 1, cursor }, db());
    expect(second).toMatchObject({ kind: "page", children: [{ type: "file", name: "README.md", path: "README.md" }] });

    const src = await getRepositoryFileTreePage({ repositoryId, path: "src", snapshotId: jobId, limit: 20, cursor: null }, db());
    expect(src).toMatchObject({ kind: "page", children: [
      { type: "directory", name: "nested", path: "src/nested" },
      { type: "file", name: "a.ts", path: "src/a.ts" },
    ] });
    const nested = await getRepositoryFileTreePage({ repositoryId, path: "src/nested", snapshotId: jobId, limit: 20, cursor: null }, db());
    expect(nested).toMatchObject({ kind: "page", children: [
      { type: "directory", name: "deeper", path: "src/nested/deeper" },
      { type: "file", name: "b.ts", path: "src/nested/b.ts" },
    ] });
  });

  it("pins tree reads to successful snapshots and excludes failed, active, and foreign job files", async () => {
    const repositoryId = await createRepository();
    const otherRepositoryId = await createRepository();
    const successfulJob = await createJob(repositoryId, { status: "succeeded", filesTotal: 1, filesProcessed: 1 });
    await insertTreeFile(successfulJob, "visible.ts");
    const activeJob = await createJob(repositoryId, { status: "running", filesTotal: 1 });
    await insertTreeFile(activeJob, "active-hidden.ts");
    const failedJob = await createJob(repositoryId, { status: "failed", filesTotal: 1, filesProcessed: 1 });
    await insertTreeFile(failedJob, "failed-hidden.ts");
    const foreignSuccessfulJob = await createJob(otherRepositoryId, { status: "succeeded", filesTotal: 1, filesProcessed: 1 });
    await insertTreeFile(foreignSuccessfulJob, "foreign-hidden.ts");

    const latest = await getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: null, limit: 20, cursor: null }, db());
    expect(latest).toMatchObject({ kind: "page", snapshot: { id: successfulJob }, children: [{ name: "visible.ts" }] });
    await expect(getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: activeJob, limit: 20, cursor: null }, db()))
      .resolves.toEqual({ kind: "snapshot_not_found" });
    await expect(getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: failedJob, limit: 20, cursor: null }, db()))
      .resolves.toEqual({ kind: "snapshot_not_found" });
    await expect(getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: foreignSuccessfulJob, limit: 20, cursor: null }, db()))
      .resolves.toEqual({ kind: "snapshot_not_found" });
  });

  it("distinguishes repositories without snapshots, successful empty snapshots, and invalid directories", async () => {
    const emptyRepositoryId = await createRepository();
    const noSnapshot = await getRepositoryFileTreePage({ repositoryId: emptyRepositoryId, path: "", snapshotId: null, limit: 20, cursor: null }, db());
    expect(noSnapshot).toMatchObject({ kind: "page", snapshot: null, children: [] });

    const emptyJob = await createJob(emptyRepositoryId, { status: "succeeded", filesTotal: 0, filesProcessed: 0 });
    const emptySnapshot = await getRepositoryFileTreePage({ repositoryId: emptyRepositoryId, path: "", snapshotId: null, limit: 20, cursor: null }, db());
    expect(emptySnapshot).toMatchObject({ kind: "page", snapshot: { id: emptyJob, fileCount: 0 }, children: [] });

    await expect(getRepositoryFileTreePage({ repositoryId: emptyRepositoryId, path: "missing", snapshotId: emptyJob, limit: 20, cursor: null }, db()))
      .resolves.toEqual({ kind: "directory_not_found" });
  });

  it("retrieves exact content from explicitly pinned older successful snapshots, including empty and Unicode text", async () => {
    const repositoryId = await createRepository();
    const olderSnapshotId = await createJob(repositoryId, {
      status: "succeeded", filesTotal: 3, filesProcessed: 3, finishedAt: "2024-01-01T00:00:00Z",
    });
    const unicodeContent = "// café 🌍\r\nexport const message = 'こんにちは';\n";
    const unicodeFileId = await insertContentFile(olderSnapshotId, "src/unicode.ts", unicodeContent);
    const emptyFileId = await insertContentFile(olderSnapshotId, "src/empty.ts", "");
    const boundaryContent = `${"é".repeat(131_071)}ab`;
    expect(Buffer.byteLength(boundaryContent, "utf8")).toBe(MAX_STORED_CONTENT_BYTES);
    const boundaryFileId = await insertContentFile(olderSnapshotId, "src/boundary.ts", boundaryContent);

    const latestSnapshotId = await createJob(repositoryId, { status: "succeeded", filesTotal: 1, filesProcessed: 1 });
    const latestFileId = await insertContentFile(latestSnapshotId, "latest.ts", "latest snapshot");

    await expect(getRepositoryFileContent({ repositoryId, fileId: unicodeFileId, snapshotId: olderSnapshotId }, db()))
      .resolves.toMatchObject({
        kind: "found",
        value: {
          repositoryId,
          snapshot: { id: olderSnapshotId, commitSha: "a".repeat(40) },
          file: { id: unicodeFileId, path: "src/unicode.ts", content: unicodeContent, sizeBytes: Buffer.byteLength(unicodeContent, "utf8") },
        },
      });
    await expect(getRepositoryFileContent({ repositoryId, fileId: emptyFileId, snapshotId: olderSnapshotId }, db()))
      .resolves.toMatchObject({ kind: "found", value: { file: { content: "", sizeBytes: 0 } } });
    await expect(getRepositoryFileContent({ repositoryId, fileId: boundaryFileId, snapshotId: olderSnapshotId }, db()))
      .resolves.toMatchObject({ kind: "found", value: { file: { sizeBytes: MAX_STORED_CONTENT_BYTES } } });
    await expect(getRepositoryFileContent({ repositoryId, fileId: latestFileId, snapshotId: latestSnapshotId }, db()))
      .resolves.toMatchObject({ kind: "found", value: { snapshot: { id: latestSnapshotId }, file: { content: "latest snapshot" } } });
    await expect(getRepositoryFileContent({ repositoryId, fileId: latestFileId, snapshotId: olderSnapshotId }, db()))
      .resolves.toEqual({ kind: "not_found" });
  });

  it("hides unavailable, oversized, foreign, failed, and active snapshot content", async () => {
    const repositoryId = await createRepository();
    const otherRepositoryId = await createRepository();
    const successful = await createJob(repositoryId, { status: "succeeded", filesTotal: 3, filesProcessed: 3 });
    const unavailableFileId = await insertContentFile(successful, "unavailable.ts", null);
    const tooLargeContent = "x".repeat(MAX_STORED_CONTENT_BYTES + 1);
    const tooLargeFileId = await insertContentFile(successful, "oversized.ts", tooLargeContent);
    const normalFileId = await insertContentFile(successful, "normal.ts", "successful content");

    const failedJob = await createJob(repositoryId, { status: "failed", filesTotal: 1, filesProcessed: 1 });
    const failedFileId = await insertContentFile(failedJob, "failed.ts", "failed content");
    const activeJob = await createJob(repositoryId, { status: "running", filesTotal: 1 });
    const activeFileId = await insertContentFile(activeJob, "active.ts", "active content");
    const foreignJob = await createJob(otherRepositoryId, { status: "succeeded", filesTotal: 1, filesProcessed: 1 });
    const foreignFileId = await insertContentFile(foreignJob, "foreign.ts", "foreign content");

    const cases = [
      { fileId: unavailableFileId, snapshotId: successful },
      { fileId: tooLargeFileId, snapshotId: successful },
      { fileId: failedFileId, snapshotId: failedJob },
      { fileId: activeFileId, snapshotId: activeJob },
      { fileId: foreignFileId, snapshotId: foreignJob },
    ];
    for (const request of cases) {
      await expect(getRepositoryFileContent({ repositoryId, ...request }, db())).resolves.toEqual({ kind: "not_found" });
    }
    await expect(getRepositoryFileContent({ repositoryId, fileId: normalFileId, snapshotId: failedJob }, db()))
      .resolves.toEqual({ kind: "not_found" });
  });
});
