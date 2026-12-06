import { beforeEach, describe, expect, it, vi } from "vitest";
import { getIndexingJobById } from "../../../../lib/indexing/queries";
import { GET } from "./route";

vi.mock("../../../../lib/indexing/queries", () => ({ getIndexingJobById: vi.fn() }));
const id = "123e4567-e89b-12d3-a456-426614174000";

describe("GET /api/indexing-jobs/[jobId]", () => {
  beforeEach(() => vi.clearAllMocks());
  const context = (jobId: string) => ({ params: Promise.resolve({ jobId }) });

  it("rejects malformed UUID and returns 404 for a missing job", async () => {
    expect((await GET(new Request("https://example.test"), context("bad"))).status).toBe(400);
    vi.mocked(getIndexingJobById).mockResolvedValue(null);
    expect((await GET(new Request("https://example.test"), context(id))).status).toBe(404);
  });

  it("handles unknown totals and zero-file success without exposing extras", async () => {
    vi.mocked(getIndexingJobById).mockResolvedValue({
      id, repositoryId: "repo-id", repository: { canonicalFullName: "owner/repo" }, status: "succeeded",
      requestedRef: null, commitSha: "abc", createdAt: "c", startedAt: "s", finishedAt: "f",
      filesTotal: 0, filesProcessed: 0, progressPercent: 100, error: null, content: "secret source",
    } as never);
    const response = await GET(new Request("https://example.test"), context(id));
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).not.toContain("secret source");
    expect(JSON.parse(body).indexingJob.progressPercent).toBe(100);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
