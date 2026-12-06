import { beforeEach, describe, expect, it, vi } from "vitest";
import { getRepositoryFileTreePage } from "../../../../../../lib/repositories/file-tree-queries";
import { GET } from "./route";

vi.mock("../../../../../../lib/repositories/file-tree-queries", () => ({ getRepositoryFileTreePage: vi.fn() }));

const repositoryId = "123e4567-e89b-12d3-a456-426614174000";
const snapshotId = "123e4567-e89b-12d3-a456-426614174001";
const context = { params: Promise.resolve({ repositoryId }) };

describe("GET /api/repositories/[repositoryId]/files/tree", () => {
  beforeEach(() => vi.clearAllMocks());

  it("validates UUIDs, paths, pagination, and explicit snapshot cursor continuation", async () => {
    const request = (url: string) => new Request(url);
    expect((await GET(request("https://example.test/api/repositories/bad/files/tree"), { params: Promise.resolve({ repositoryId: "bad" }) })).status).toBe(400);
    expect((await GET(request(`https://example.test/api/repositories/${repositoryId}/files/tree?path=..%2Fsecret`), context)).status).toBe(400);
    expect((await GET(request(`https://example.test/api/repositories/${repositoryId}/files/tree?limit=51`), context)).status).toBe(400);
    const cursor = Buffer.from(JSON.stringify({ v: 1, r: repositoryId, s: snapshotId, p: "", t: "file", n: "a.ts" })).toString("base64url");
    expect((await GET(request(`https://example.test/api/repositories/${repositoryId}/files/tree?cursor=${cursor}`), context)).status).toBe(400);
    expect(getRepositoryFileTreePage).not.toHaveBeenCalled();
  });

  it("returns allowlisted snapshot metadata and child fields with no-store", async () => {
    vi.mocked(getRepositoryFileTreePage).mockResolvedValue({
      kind: "page",
      repositoryId,
      snapshot: { id: snapshotId, commitSha: "abc123", finishedAt: "2026-12-06T12:34:56.123456Z", fileCount: 1 },
      path: "",
      children: [
        { type: "directory", name: "src", path: "src", hasChildren: true },
        { type: "file", fileId: "123e4567-e89b-12d3-a456-426614174002", name: "index.ts", path: "index.ts", extension: ".ts", fileType: "source", language: "TypeScript", sizeBytes: 42, isEntryPoint: true, content: "must not serialize", contentSha256: "must not serialize" } as never,
      ],
      nextCursor: null,
    });
    const response = await GET(
      new Request(`https://example.test/api/repositories/${repositoryId}/files/tree?path=src&snapshotId=${snapshotId}&limit=10`),
      context,
    );
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(body)).toMatchObject({ snapshot: { id: snapshotId }, children: [{ type: "directory" }, { type: "file", sizeBytes: 42 }] });
    expect(body).not.toContain("must not serialize");
    expect(getRepositoryFileTreePage).toHaveBeenCalledWith({
      repositoryId,
      path: "src",
      snapshotId,
      limit: 10,
      cursor: null,
    });
  });

  it("distinguishes an unindexed repository from missing repository/directory/snapshot and sanitizes failures", async () => {
    vi.mocked(getRepositoryFileTreePage).mockResolvedValue({
      kind: "page", repositoryId, snapshot: null, path: "", children: [], nextCursor: null,
    });
    const url = `https://example.test/api/repositories/${repositoryId}/files/tree`;
    const empty = await GET(new Request(url), context);
    expect(empty.status).toBe(200);
    await expect(empty.json()).resolves.toMatchObject({ snapshot: null, children: [] });

    for (const kind of ["repository_not_found", "snapshot_not_found", "directory_not_found"] as const) {
      vi.mocked(getRepositoryFileTreePage).mockResolvedValue({ kind });
      const response = await GET(new Request(url), context);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    vi.mocked(getRepositoryFileTreePage).mockRejectedValue(new Error("private database diagnostic"));
    const failed = await GET(new Request(url), context);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("private database diagnostic");
  });
});
