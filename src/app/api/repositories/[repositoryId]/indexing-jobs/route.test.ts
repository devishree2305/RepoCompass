import { beforeEach, describe, expect, it, vi } from "vitest";
import { listRepositoryIndexingJobsPage } from "../../../../../lib/indexing/queries";
import { repositoryExists } from "../../../../../lib/repositories/queries";
import { GET } from "./route";

vi.mock("../../../../../lib/indexing/queries", () => ({ listRepositoryIndexingJobsPage: vi.fn() }));
vi.mock("../../../../../lib/repositories/queries", () => ({ repositoryExists: vi.fn() }));
const id = "123e4567-e89b-12d3-a456-426614174000";

describe("GET /api/repositories/[repositoryId]/indexing-jobs", () => {
  beforeEach(() => vi.clearAllMocks());
  const context = (repositoryId: string) => ({ params: Promise.resolve({ repositoryId }) });

  it("returns 404 for unknown repository and validates pagination", async () => {
    vi.mocked(repositoryExists).mockResolvedValue(false);
    expect((await GET(new Request(`https://example.test/api/repositories/${id}/indexing-jobs`), context(id))).status).toBe(404);
    expect((await GET(new Request(`https://example.test/api/repositories/${id}/indexing-jobs?cursor=bad`), context(id))).status).toBe(400);
  });

  it("returns job history progress and sanitized error fields", async () => {
    vi.mocked(repositoryExists).mockResolvedValue(true);
    vi.mocked(listRepositoryIndexingJobsPage).mockResolvedValue({ items: [{
      id: "123e4567-e89b-12d3-a456-426614174001", repositoryId: id, repository: { canonicalFullName: "owner/repo" },
      requestedRef: "main", commitSha: "abc", status: "failed", createdAt: "created", startedAt: "started",
      finishedAt: "finished", filesTotal: 2, filesProcessed: 1, progressPercent: 50,
      error: { code: "github_unavailable", message: "GitHub could not provide the requested repository data." },
      errorMessage: "private database details",
    } as never], nextCursor: null });
    const response = await GET(new Request(`https://example.test/api/repositories/${id}/indexing-jobs`), context(id));
    const payload = await response.json();
    expect(payload.items[0]).toMatchObject({ status: "failed", progressPercent: 50, error: { code: "github_unavailable" } });
    expect(JSON.stringify(payload)).not.toContain("private database details");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
