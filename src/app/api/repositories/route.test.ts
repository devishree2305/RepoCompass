import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listRepositoriesPage } from "../../../lib/repositories/queries";
import { handleRepositorySubmission } from "../../../lib/repositories/submission";
import { GET, POST } from "./route";

vi.mock("../../../lib/repositories/queries", () => ({ listRepositoriesPage: vi.fn() }));
vi.mock("../../../lib/repositories/submission", () => ({ handleRepositorySubmission: vi.fn() }));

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

describe("POST /api/repositories", () => {
  const token = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64url");
  const makeRequest = (authorized = false) => new Request("http://internal:3000/api/repositories", {
    method: "POST", body: "{}", headers: {
      Origin: "https://demo.example.test", Host: "demo.example.test", "Content-Type": "application/json",
      ...(authorized ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("REPOCOMPASS_OWNER_TOKEN", token);
    vi.stubEnv("REPOCOMPASS_PUBLIC_ORIGIN", "https://demo.example.test");
    vi.stubEnv("REPOCOMPASS_ALLOW_LOCAL_MUTATIONS", "true");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("rejects an unauthenticated caller before parsing the body or entering submission", async () => {
    const request = makeRequest();
    const response = await POST(request);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "owner_authorization_required" } });
    expect(request.bodyUsed).toBe(false);
    expect(handleRepositorySubmission).not.toHaveBeenCalled();
  });

  it("passes an authenticated same-origin request to the existing submission handler", async () => {
    vi.mocked(handleRepositorySubmission).mockResolvedValue(new Response(null, { status: 202 }));
    const request = makeRequest(true);
    expect((await POST(request)).status).toBe(202);
    expect(handleRepositorySubmission).toHaveBeenCalledWith(request);
  });

  it("fails closed when access configuration is unavailable but keeps GET public", async () => {
    vi.stubEnv("REPOCOMPASS_OWNER_TOKEN", "");
    expect((await POST(makeRequest(true))).status).toBe(503);
    expect(handleRepositorySubmission).not.toHaveBeenCalled();
    vi.mocked(listRepositoriesPage).mockResolvedValue({ items: [], nextCursor: null });
    expect((await GET(new Request("https://demo.example.test/api/repositories"))).status).toBe(200);
  });
});
