import { EventEmitter } from "node:events";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { upsertRepository } from "../repositories/persistence";
import {
  createRepositoryIndexingJob,
  PRODUCTION_INDEXING_LIMITS,
  type CreateRepositoryIndexingJobInput,
} from "./persistence";

const repositoryId = "e7c3f202-566b-4f6d-a360-e452ea408862";
const jobId = "8c21dfb7-401f-4cb9-89ad-4da3ab73cf81";

const input: CreateRepositoryIndexingJobInput = {
  repository: {
    githubRepoId: 123456,
    owner: "OpenAI",
    name: "RepoCompass",
    canonicalFullName: "openai/repocompass",
    defaultBranch: "main",
    description: "Repository understanding",
  },
  requestedRef: "feature/initial-index",
  commitSha: "a".repeat(40),
};

function createMockPool(options: {
  failRepositoryUpsert?: Error;
  failJobInsert?: Error;
  failRollback?: Error;
  failAdmissionLock?: Error;
  loseConnectionAt?: string;
  admission?: { alreadyActive: boolean; alreadyIndexed: boolean; retainedJobs: number; activeJobs: number };
  repositoryId?: string;
} = {}) {
  const calls: { text: string; values: unknown[] | undefined }[] = [];
  const events = new EventEmitter();
  const client = Object.assign(events, {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      const normalized = text.trim().replace(/\s+/g, " ");

      if (options.loseConnectionAt && normalized.startsWith(options.loseConnectionAt)) {
        events.emit("error", new Error("private socket diagnostic"));
      }

      if (normalized.startsWith("BEGIN") || normalized === "COMMIT" || normalized === "ROLLBACK") {
        if (normalized === "ROLLBACK" && options.failRollback) {
          throw options.failRollback;
        }
        return { rows: [] };
      }

      if (normalized.startsWith("SELECT set_config")) return { rows: [] };
      if (normalized.startsWith("SELECT pg_advisory_xact_lock")) {
        if (options.failAdmissionLock) throw options.failAdmissionLock;
        return { rows: [] };
      }
      if (normalized.startsWith("SELECT EXISTS")) {
        return { rows: [options.admission ?? {
          alreadyActive: false, alreadyIndexed: false,
          retainedJobs: PRODUCTION_INDEXING_LIMITS.retainedJobs - 1,
          activeJobs: PRODUCTION_INDEXING_LIMITS.activeJobs - 1,
        }] };
      }

      if (normalized.startsWith("INSERT INTO repositories")) {
        if (options.failRepositoryUpsert) throw options.failRepositoryUpsert;
        return {
          rows: [
            {
              id: options.repositoryId ?? repositoryId,
              githubRepoId: String(values?.[1]),
              owner: values?.[2],
              name: values?.[3],
              canonicalFullName: values?.[4],
              defaultBranch: values?.[5],
              description: values?.[6],
            },
          ],
        };
      }

      if (normalized.startsWith("INSERT INTO indexing_jobs")) {
        if (options.failJobInsert) throw options.failJobInsert;
        return {
          rows: [
            {
              id: jobId,
              repositoryId: options.repositoryId ?? repositoryId,
              status: "queued",
              requestedRef: input.requestedRef,
              commitSha: input.commitSha,
              filesTotal: null,
              filesProcessed: 0,
            },
          ],
        };
      }

      throw new Error(`Unexpected SQL statement: ${normalized}`);
    }),
    release: vi.fn(),
  });
  const pool = { connect: vi.fn().mockResolvedValue(client) };

  return {
    calls,
    client,
    pool: pool as unknown as Pick<Pool, "connect">,
  };
}

describe("createRepositoryIndexingJob", () => {
  it("serializes production admissions before reading caps or writing a new repository", async () => {
    const mock = createMockPool();
    const result = await createRepositoryIndexingJob(input, { pool: mock.pool, enforceProductionAdmission: true });
    expect(result.kind).toBe("created");
    const statements = mock.calls.map(({ text }) => text.trim());
    expect(statements[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED");
    expect(statements[1]).toContain("set_config('lock_timeout'");
    expect(statements[2]).toContain("pg_advisory_xact_lock");
    expect(statements[3]).toContain("j.status = 'succeeded'");
    expect(statements[3]).toContain("FROM indexing_jobs LIMIT");
    expect(mock.calls[3].values).toEqual([
      String(input.repository.githubRepoId), input.commitSha,
      PRODUCTION_INDEXING_LIMITS.retainedJobs, PRODUCTION_INDEXING_LIMITS.activeJobs,
    ]);
    expect(statements[4]).toContain("INSERT INTO repositories");
    expect(statements[5]).toContain("INSERT INTO indexing_jobs");
    expect(statements[6]).toBe("COMMIT");
  });

  it.each([
    [{ alreadyActive: true }, "already_active"],
    [{ alreadyIndexed: true }, "already_indexed"],
    [{ retainedJobs: PRODUCTION_INDEXING_LIMITS.retainedJobs }, "storage_full"],
    [{ activeJobs: PRODUCTION_INDEXING_LIMITS.activeJobs }, "capacity_reached"],
  ] as const)("rolls back without inserting anything for production admission %j", async (override, kind) => {
    const mock = createMockPool({ admission: {
      alreadyActive: false, alreadyIndexed: false, retainedJobs: 2, activeJobs: 1, ...override,
    } });
    const result = await createRepositoryIndexingJob(input, { pool: mock.pool, enforceProductionAdmission: true });
    expect(result).toEqual({ kind });
    expect(mock.calls.map(({ text }) => text.trim()).at(-1)).toBe("ROLLBACK");
    expect(mock.calls.some(({ text }) => text.trim().startsWith("INSERT"))).toBe(false);
  });

  it("fails closed when production admission cannot acquire its advisory lock", async () => {
    const mock = createMockPool({ failAdmissionLock: new Error("private query diagnostic") });
    const result = await createRepositoryIndexingJob(input, { pool: mock.pool, enforceProductionAdmission: true });
    expect(result).toEqual({ kind: "database_failure" });
    expect(mock.calls.map(({ text }) => text.trim()).at(-1)).toBe("ROLLBACK");
    expect(mock.calls.some(({ text }) => text.trim().startsWith("INSERT"))).toBe(false);
  });

  it.each([
    ["SELECT pg_advisory_xact_lock", true],
    ["INSERT INTO repositories", false],
    ["INSERT INTO indexing_jobs", false],
    ["COMMIT", false],
  ] as const)("absorbs a socket loss during %s and discards the client", async (loseConnectionAt, enforceProductionAdmission) => {
    const mock = createMockPool({ loseConnectionAt });
    let listenersAtRelease: number | undefined;
    mock.client.release.mockImplementation(() => {
      listenersAtRelease = mock.client.listenerCount("error");
    });
    const result = await createRepositoryIndexingJob(input, { pool: mock.pool, enforceProductionAdmission });
    expect(result).toEqual({ kind: "database_failure" });
    const statements = mock.calls.map(({ text }) => text.trim());
    expect(statements.at(-1)).toMatch(new RegExp("^" + loseConnectionAt));
    expect(statements).not.toContain("ROLLBACK");
    expect(mock.client.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(listenersAtRelease).toBe(1);
    expect(mock.client.listenerCount("error")).toBe(0);
  });

  it("inserts a repository and a queued job in one transaction", async () => {
    const mock = createMockPool();

    const result = await createRepositoryIndexingJob(input, { pool: mock.pool });

    expect(result).toMatchObject({
      kind: "created",
      repository: {
        id: repositoryId,
        canonicalFullName: "openai/repocompass",
      },
      job: {
        id: jobId,
        repositoryId,
        status: "queued",
        requestedRef: input.requestedRef,
        commitSha: input.commitSha,
        filesTotal: null,
        filesProcessed: 0,
      },
    });
    expect(mock.calls.map(({ text }) => text.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "INSERT",
      "INSERT",
      "COMMIT",
    ]);
    expect(mock.client.release).toHaveBeenCalledOnce();
    expect(mock.client.listenerCount("error")).toBe(0);
    expect(mock.pool.connect).toHaveBeenCalledOnce();
    expect(
      mock.calls.some(({ text }) => /(?:UPDATE|DELETE)\s+(?:indexing_jobs|repository_files)/i.test(text)),
    ).toBe(false);
  });

  it("upserts existing repository metadata by GitHub ID and preserves its database ID", async () => {
    const mock = createMockPool({ repositoryId });

    const result = await createRepositoryIndexingJob(
      {
        ...input,
        repository: {
          ...input.repository,
          owner: "OpenAI",
          name: "RepoCompass-Next",
          canonicalFullName: "openai/repocompass-next",
          description: "Updated description",
        },
      },
      { pool: mock.pool },
    );

    expect(result.kind).toBe("created");
    const upsert = mock.calls.find(({ text }) => text.includes("INSERT INTO repositories"));
    expect(upsert?.text).toContain(
      "ON CONFLICT ON CONSTRAINT repositories_github_repo_id_key",
    );
    expect(upsert?.text).toContain("canonical_full_name = EXCLUDED.canonical_full_name");
    expect(upsert?.values?.[4]).toBe("openai/repocompass-next");
    expect(result).toMatchObject({
      kind: "created",
      repository: {
        id: repositoryId,
        owner: "OpenAI",
        name: "RepoCompass-Next",
        canonicalFullName: "openai/repocompass-next",
        description: "Updated description",
      },
    });
  });

  it("keeps all data values parameterized and canonical names normalized", async () => {
    const maliciousLookingDescription = "description'); DELETE FROM repositories; --";
    const testInput = {
      ...input,
      repository: {
        ...input.repository,
        owner: "MiXeD",
        name: "RepoName",
        canonicalFullName: "ignored-untrusted-canonical-value",
        description: maliciousLookingDescription,
      },
    };
    const mock = createMockPool();

    await createRepositoryIndexingJob(testInput, { pool: mock.pool });

    const upsert = mock.calls.find(({ text }) => text.includes("INSERT INTO repositories"));
    const jobInsert = mock.calls.find(({ text }) => text.includes("INSERT INTO indexing_jobs"));
    expect(upsert?.text).not.toContain(maliciousLookingDescription);
    expect(upsert?.values).toContain(maliciousLookingDescription);
    expect(upsert?.values?.[4]).toBe("mixed/reponame");
    expect(upsert?.text).toContain("VALUES ($1, $2, $3, $4, $5, $6, $7)");
    expect(jobInsert?.text).toContain("VALUES ($1, $2, $3, $4, $5, $6, $7)");
    expect(jobInsert?.values).toEqual([
      expect.stringMatching(/^[0-9a-f-]{36}$/i),
      repositoryId,
      "queued",
      input.requestedRef,
      input.commitSha,
      null,
      0,
    ]);
  });

  it("stores the largest supported safe GitHub ID as its exact decimal string", async () => {
    const mock = createMockPool();
    const maxSafeIdInput = {
      ...input,
      repository: { ...input.repository, githubRepoId: Number.MAX_SAFE_INTEGER },
    };

    const result = await createRepositoryIndexingJob(maxSafeIdInput, { pool: mock.pool });

    expect(result.kind).toBe("created");
    const upsert = mock.calls.find(({ text }) => text.includes("INSERT INTO repositories"));
    expect(upsert?.values?.[1]).toBe("9007199254740991");
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid GitHub repository ID %s before connecting",
    async (githubRepoId) => {
      const mock = createMockPool();
      const invalidInput = {
        ...input,
        repository: { ...input.repository, githubRepoId },
      } as CreateRepositoryIndexingJobInput;

      await expect(createRepositoryIndexingJob(invalidInput, { pool: mock.pool })).resolves.toEqual({
        kind: "invalid_repository_id",
      });
      expect(mock.pool.connect).not.toHaveBeenCalled();
      expect(mock.client.query).not.toHaveBeenCalled();
    },
  );

  it("validates IDs again at the repository persistence boundary", async () => {
    const query = vi.fn();
    const client = { query } as unknown as Pick<PoolClient, "query">;
    const invalidMetadata = {
      ...input.repository,
      githubRepoId: Number.MAX_SAFE_INTEGER + 1,
    };

    await expect(upsertRepository(client, invalidMetadata)).rejects.toMatchObject({
      name: "InvalidGitHubRepositoryIdError",
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("returns already_active for the existing partial unique-index conflict", async () => {
    const conflict = Object.assign(new Error("duplicate key diagnostics"), {
      code: "23505",
      constraint: "indexing_jobs_one_active_per_repository_idx",
    });
    const mock = createMockPool({ failJobInsert: conflict });

    const result = await createRepositoryIndexingJob(input, { pool: mock.pool });

    expect(result).toEqual({ kind: "already_active" });
    expect(mock.calls.map(({ text }) => text.trim())).toContain("ROLLBACK");
    expect(mock.calls.map(({ text }) => text.trim())).not.toContain("COMMIT");
  });

  it("rolls back the repository upsert when job insertion fails", async () => {
    const mock = createMockPool({
      failJobInsert: new Error("sensitive database detail"),
    });

    const result = await createRepositoryIndexingJob(input, { pool: mock.pool });

    expect(result).toEqual({ kind: "database_failure" });
    expect(JSON.stringify(result)).not.toContain("sensitive database detail");
    const statements = mock.calls.map(({ text }) => text.trim());
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(statements.indexOf("ROLLBACK")).toBeGreaterThan(
      statements.findIndex((statement) => statement.includes("INSERT INTO repositories")),
    );
    expect(mock.client.release).toHaveBeenCalledOnce();
  });

  it("discards the client if rollback fails", async () => {
    const mock = createMockPool({
      failJobInsert: new Error("job insert diagnostic"),
      failRollback: new Error("rollback diagnostic"),
    });

    const result = await createRepositoryIndexingJob(input, { pool: mock.pool });

    expect(result).toEqual({ kind: "database_failure" });
    expect(JSON.stringify(result)).not.toContain("diagnostic");
    expect(mock.calls.map(({ text }) => text.trim())).toContain("ROLLBACK");
    expect(mock.calls.map(({ text }) => text.trim())).not.toContain("COMMIT");
    expect(mock.client.release).toHaveBeenCalledOnce();
    expect(mock.client.release).toHaveBeenCalledWith(true);
  });

  it("rolls back canonical-name uniqueness conflicts without treating them as active jobs", async () => {
    const conflict = Object.assign(new Error("canonical uniqueness detail"), {
      code: "23505",
      constraint: "repositories_canonical_full_name_key",
    });
    const mock = createMockPool({ failRepositoryUpsert: conflict });

    const result = await createRepositoryIndexingJob(input, { pool: mock.pool });

    expect(result).toEqual({ kind: "database_failure" });
    expect(JSON.stringify(result)).not.toContain("canonical uniqueness detail");
    const statements = mock.calls.map(({ text }) => text.trim());
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(statements.some((statement) => statement.includes("INSERT INTO indexing_jobs"))).toBe(
      false,
    );
    expect(mock.client.release).toHaveBeenCalledOnce();
    expect(mock.client.release).toHaveBeenCalledWith();
  });

  it("returns a sanitized database failure if the transaction cannot begin", async () => {
    const mock = createMockPool();
    mock.client.query.mockImplementationOnce(async () => {
      throw new Error("private connection string and database detail");
    });

    const result = await createRepositoryIndexingJob(input, { pool: mock.pool });

    expect(result).toEqual({ kind: "database_failure" });
    expect(JSON.stringify(result)).not.toContain("private connection string");
    expect(mock.calls.map(({ text }) => text.trim())).not.toContain("COMMIT");
  });
});
