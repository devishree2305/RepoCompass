import { describe, expect, it, vi } from "vitest";
import { decodeCursor } from "../api/pagination";
import { getRepositoryById, listRepositoriesPage } from "./queries";

const precise = "2026-12-06T12:34:56.123456Z";
const id = "123e4567-e89b-12d3-a456-426614174000";

describe("repository read queries", () => {
  it("uses bounded parameterized keyset pagination and preserves database microseconds", async () => {
    const repositoryRow = (rowId: string) => ({
      id: rowId, owner: "owner", name: "repo", canonicalFullName: "owner/repo", defaultBranch: "main", description: null,
        createdAt: precise, updatedAt: precise, listTimestamp: precise, activeJobId: null, activeJobStatus: null,
        activeJobCreatedAt: null, activeJobStartedAt: null, activeJobFilesTotal: null, activeJobFilesProcessed: null,
        snapshotJobId: null, snapshotCommitSha: null, snapshotFinishedAt: null, snapshotFileCount: null,
    });
    const query = vi.fn().mockResolvedValue({ rows: [repositoryRow(id), repositoryRow("123e4567-e89b-12d3-a456-426614174002")] });
    const first = await listRepositoriesPage({ limit: 1, cursor: null }, { query } as never);
    expect(query.mock.calls[0][1]).toEqual([2]);
    expect(query.mock.calls[0][0]).toContain("ORDER BY repository.created_at DESC, repository.id DESC");
    expect(query.mock.calls[0][0]).not.toContain("SELECT *");
    expect(first.items[0].latestSuccessfulSnapshot).toBeNull();
    const cursor = decodeCursor(first.nextCursor!);
    expect(cursor).toEqual({ timestamp: precise, id });

    query.mockResolvedValueOnce({ rows: [] });
    await listRepositoriesPage({ limit: 20, cursor }, { query } as never);
    expect(query.mock.calls[1][1]).toEqual([precise, id, 21]);
    expect(query.mock.calls[1][0]).toContain("repository.created_at, repository.id) < ($1::timestamptz, $2::uuid)");
  });

  it("selects the latest successful snapshot separately from active attempts", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await getRepositoryById(id, { query } as never);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain("job.status = 'succeeded'");
    expect(sql).toContain("ORDER BY job.finished_at DESC, job.id DESC");
    expect(sql).toContain("status IN ('queued', 'running')");
    expect(sql).toContain("repository_files");
    expect(sql).not.toMatch(/\bcontent\b/i);
    expect(query.mock.calls[0][1]).toEqual([id]);
  });
});
