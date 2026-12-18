import { randomUUID, randomInt } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertDedicatedIntegrationDatabaseUrl } from "../../../src/lib/db/integration-test-database";
import {
  createRepositoryIndexingJob, PRODUCTION_INDEXING_LIMITS,
  type CreateRepositoryIndexingJobInput,
} from "../../../src/lib/indexing/persistence";

const connectionString = assertDedicatedIntegrationDatabaseUrl(process.env.REPOCOMPASS_TEST_DATABASE_URL);
let pool: Pool | undefined;
const githubIds: number[] = [];

function db(): Pool {
  if (!pool) throw new Error("Indexing admission integration setup did not complete.");
  return pool;
}

beforeAll(async () => {
  pool = new Pool({ connectionString, max: 3, connectionTimeoutMillis: 3_000 });
  const result = await db().query<{ dedicated: boolean; migrated: boolean }>(
    `SELECT current_database() = 'repocompass_test' AS dedicated,
       to_regclass('public.indexing_jobs') IS NOT NULL
       AND to_regclass('public.repositories') IS NOT NULL AS migrated`,
  );
  if (!result.rows[0]?.dedicated || !result.rows[0]?.migrated) {
    throw new Error("Indexing admission integration requires the existing migrated repocompass_test database.");
  }
  // Global production limits are deliberately exercised against the real tables.
  // Refuse a crowded or active database instead of deleting unrelated fixtures.
  const state = await db().query<{ retained: number; active: number }>(
    `SELECT count(*)::integer AS retained,
      count(*) FILTER (WHERE status IN ('queued','running'))::integer AS active FROM indexing_jobs`,
  );
  if (state.rows[0].active !== 0 || state.rows[0].retained > PRODUCTION_INDEXING_LIMITS.retainedJobs - 3) {
    throw new Error("Indexing admission integration requires a stopped worker, no active jobs, and at least three free retained-job slots in repocompass_test.");
  }
});

afterEach(async () => {
  if (!githubIds.length) return;
  await db().query("DELETE FROM repositories WHERE github_repo_id = ANY($1::bigint[])", [githubIds]);
  githubIds.length = 0;
});
afterAll(async () => { await pool?.end(); });

function input(commitSha = "a".repeat(40)): CreateRepositoryIndexingJobInput {
  const suffix = randomUUID();
  // Check cleanup keys only for rows actually created by these test inputs.
  const githubRepoId = randomInt(1_000_000_000, 100_000_000_000_000);
  return {
    repository: {
      githubRepoId, owner: "admission-fixture", name: suffix,
      canonicalFullName: "admission-fixture/" + suffix, defaultBranch: "main", description: null,
    },
    commitSha, requestedRef: null,
  };
}

async function submit(request: CreateRepositoryIndexingJobInput, enforceProductionAdmission = true) {
  // Track only fixture IDs known to be absent. This check is a test-fixture
  // collision guard, not part of production admission.
  if (!githubIds.includes(request.repository.githubRepoId)) {
    const found = await db().query("SELECT 1 FROM repositories WHERE github_repo_id=$1", [request.repository.githubRepoId]);
    if (found.rowCount !== 0) throw new Error("Unexpected fixture GitHub ID collision.");
    githubIds.push(request.repository.githubRepoId);
  }
  return createRepositoryIndexingJob(request, { pool: db(), enforceProductionAdmission });
}

async function failOrSucceed(jobId: string, status: "failed" | "succeeded"): Promise<void> {
  await db().query(
    `UPDATE indexing_jobs SET status=$2, started_at=now(), finished_at=now(),
      files_total=0, files_processed=0 WHERE id=$1`,
    [jobId, status],
  );
}

describe("production indexing admission PostgreSQL integration", () => {
  it("serializes concurrent claim attempts and allows only the two globally active jobs", async () => {
    const requests = Array.from({ length: PRODUCTION_INDEXING_LIMITS.activeJobs + 1 }, () => input());
    const results = await Promise.all(requests.map(request => submit(request)));
    expect(results.map(result => result.kind).sort()).toEqual(["capacity_reached", "created", "created"]);
    const rejected = results.findIndex(result => result.kind === "capacity_reached");
    expect((await db().query("SELECT id FROM repositories WHERE github_repo_id=$1",
      [requests[rejected].repository.githubRepoId])).rowCount).toBe(0);
    const admitted = results.findIndex(result => result.kind === "created");
    expect(await submit(requests[admitted])).toEqual({ kind: "already_active" });
  });

  it("rejects the same successful commit without overwriting metadata and permits a failed commit retry", async () => {
    const firstInput = input();
    const first = await submit(firstInput);
    if (first.kind !== "created") throw new Error("Expected an initial fixture job.");
    await failOrSucceed(first.job.id, "succeeded");
    const duplicate = { ...firstInput, commitSha: firstInput.commitSha.toUpperCase(), repository: {
      ...firstInput.repository, description: "This duplicate must not update the repository.",
    } };
    expect(await submit(duplicate)).toEqual({ kind: "already_indexed" });
    expect((await db().query<{ description: string | null }>("SELECT description FROM repositories WHERE id=$1",
      [first.repository.id])).rows[0].description).toBeNull();
    const nextCommit = { ...firstInput, commitSha: "b".repeat(40) };
    const next = await submit(nextCommit);
    if (next.kind !== "created") throw new Error("Expected a new commit job.");
    await failOrSucceed(next.job.id, "failed");
    expect(await submit(nextCommit)).toMatchObject({ kind: "created" });
    expect((await db().query<{ status: string }>("SELECT status FROM indexing_jobs WHERE id=$1",
      [first.job.id])).rows[0].status).toBe("succeeded");
  });

  it("charges failed retained attempts against the storage admission limit and rejects concurrent overflow", async () => {
    const before = await db().query<{ retained: number }>("SELECT count(*)::integer AS retained FROM indexing_jobs");
    const remaining = PRODUCTION_INDEXING_LIMITS.retainedJobs - before.rows[0].retained;
    for (let index = 0; index < remaining - 1; index++) {
      const seed = await submit(input());
      if (seed.kind !== "created") throw new Error("Expected a retained fixture attempt.");
      await failOrSucceed(seed.job.id, "failed");
    }
    const requests = [input(), input()];
    const results = await Promise.all(requests.map(request => submit(request)));
    expect(results.map(result => result.kind).sort()).toEqual(["created", "storage_full"]);
    const rejected = results.findIndex(result => result.kind === "storage_full");
    expect((await db().query("SELECT id FROM repositories WHERE github_repo_id=$1",
      [requests[rejected].repository.githubRepoId])).rowCount).toBe(0);
    expect(await db().query<{ retained: number }>("SELECT count(*)::integer AS retained FROM indexing_jobs"))
      .toMatchObject({ rows: [{ retained: PRODUCTION_INDEXING_LIMITS.retainedJobs }] });
  });
});
