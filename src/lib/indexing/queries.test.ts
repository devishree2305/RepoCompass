import { describe, expect, it, vi } from "vitest";
import { decodeCursor } from "../api/pagination";
import { getIndexingJobById, listRepositoryIndexingJobsPage } from "./queries";

const repositoryId = "123e4567-e89b-12d3-a456-426614174000";
const jobId = "123e4567-e89b-12d3-a456-426614174001";
const precise = "2026-12-06T12:34:56.123456Z";

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: jobId, repositoryId, canonicalFullName: "owner/repo", status: "failed", requestedRef: "main",
    commitSha: "abc", createdAt: precise, startedAt: precise, finishedAt: precise, listTimestamp: precise,
    filesTotal: 0, filesProcessed: 0, errorCode: "database-password-secret", ...overrides,
  };
}

describe("indexing-job read queries", () => {
  it("paginates history deterministically with exact timestamp cursor values", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [row(), row({ id: "123e4567-e89b-12d3-a456-426614174002" })] });
    const page = await listRepositoryIndexingJobsPage({ repositoryId, limit: 1, cursor: null }, { query } as never);
    expect(page.items[0]).toMatchObject({
      status: "failed", progressPercent: 0,
      error: { code: "unknown_error", message: "Indexing failed due to an unexpected error." },
    });
    expect(JSON.stringify(page)).not.toContain("database-password-secret");
    const cursor = decodeCursor(page.nextCursor!);
    expect(cursor).toEqual({ timestamp: precise, id: jobId });
    query.mockResolvedValueOnce({ rows: [] });
    await listRepositoryIndexingJobsPage({ repositoryId, limit: 20, cursor }, { query } as never);
    expect(query.mock.calls[1][1]).toEqual([repositoryId, precise, jobId, 21]);
    expect(query.mock.calls[1][0]).toContain("ORDER BY job.created_at DESC, job.id DESC");
  });

  it("handles null totals, zero-file success, active lookup, and excludes source columns", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [row({ status: "succeeded", filesTotal: null, errorCode: null })] });
    const unknown = await getIndexingJobById(jobId, { query } as never);
    expect(unknown?.progressPercent).toBeNull();
    query.mockResolvedValueOnce({ rows: [row({ status: "succeeded", filesTotal: 0, errorCode: null })] });
    expect((await getIndexingJobById(jobId, { query } as never))?.progressPercent).toBe(100);
    expect(query.mock.calls[1][0]).not.toMatch(/\bcontent\b/i);
  });
});
