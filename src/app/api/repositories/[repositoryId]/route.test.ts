import { beforeEach, describe, expect, it, vi } from "vitest";
import { getRepositoryById } from "../../../../lib/repositories/queries";
import { GET } from "./route";

vi.mock("../../../../lib/repositories/queries", () => ({ getRepositoryById: vi.fn() }));
const id = "123e4567-e89b-12d3-a456-426614174000";

describe("GET /api/repositories/[repositoryId]", () => {
  beforeEach(() => vi.clearAllMocks());
  const request = new Request("https://example.test/api/repositories/" + id);
  const context = (repositoryId: string) => ({ params: Promise.resolve({ repositoryId }) });

  it("validates UUIDs before querying and returns not found for missing rows", async () => {
    expect((await GET(request, context("not-a-uuid"))).status).toBe(400);
    expect(getRepositoryById).not.toHaveBeenCalled();
    vi.mocked(getRepositoryById).mockResolvedValue(null);
    expect((await GET(request, context(id))).status).toBe(404);
  });

  it("returns repository summary with no-store", async () => {
    vi.mocked(getRepositoryById).mockResolvedValue({
      id, owner: "owner", name: "repo", canonicalFullName: "owner/repo", defaultBranch: "main",
      description: null, createdAt: "created", updatedAt: "updated", activeJob: null,
      latestSuccessfulSnapshot: { jobId: "job", commitSha: "sha", finishedAt: "finished", fileCount: 3 },
    });
    const response = await GET(request, context(id));
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({ repository: { id, latestSuccessfulSnapshot: { fileCount: 3 } } });
  });
});
