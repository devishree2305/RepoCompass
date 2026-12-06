import { beforeEach, describe, expect, it, vi } from "vitest";
import { listRepositoriesPage } from "../../../lib/repositories/queries";
import { GET } from "./route";

vi.mock("../../../lib/repositories/queries", () => ({ listRepositoriesPage: vi.fn() }));

describe("GET /api/repositories", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns an allowlisted page and disables caching", async () => {
    vi.mocked(listRepositoriesPage).mockResolvedValue({
      items: [{
        id: "123e4567-e89b-12d3-a456-426614174000", owner: "o", name: "r", canonicalFullName: "o/r",
        defaultBranch: "main", description: null, createdAt: "2026-12-06T00:00:00.000001Z",
        updatedAt: "2026-12-06T00:00:00.000001Z", activeJob: null,
        latestSuccessfulSnapshot: { jobId: "123e4567-e89b-12d3-a456-426614174001", commitSha: "abc", finishedAt: "2026-12-06T00:00:00.000001Z", fileCount: 0 },
        githubRepoId: "private", internal: "private",
      } as never], nextCursor: null,
    });
    const response = await GET(new Request("https://example.test/api/repositories"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await response.json();
    expect(payload.items[0]).not.toHaveProperty("githubRepoId");
    expect(payload.items[0]).not.toHaveProperty("internal");
    expect(payload.items[0].latestSuccessfulSnapshot.fileCount).toBe(0);
    expect(listRepositoriesPage).toHaveBeenCalledWith({ ok: true, limit: 20, cursor: null });
  });

  it("rejects invalid pagination and sanitizes database failures", async () => {
    expect((await GET(new Request("https://example.test/api/repositories?limit=51"))).status).toBe(400);
    vi.mocked(listRepositoriesPage).mockRejectedValue(new Error("private SQL diagnostic"));
    const response = await GET(new Request("https://example.test/api/repositories"));
    const body = await response.text();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).not.toContain("private SQL diagnostic");
  });
});
