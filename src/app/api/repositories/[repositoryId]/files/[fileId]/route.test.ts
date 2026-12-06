import { beforeEach, describe, expect, it, vi } from "vitest";
import { getRepositoryFileContent } from "../../../../../../lib/repositories/file-content-query";
import { GET } from "./route";

vi.mock("../../../../../../lib/repositories/file-content-query", () => ({ getRepositoryFileContent: vi.fn() }));

const repositoryId = "123e4567-e89b-12d3-a456-426614174000";
const fileId = "123e4567-e89b-12d3-a456-426614174002";
const snapshotId = "123e4567-e89b-12d3-a456-426614174001";
const context = (repositoryIdValue = repositoryId, fileIdValue = fileId) => ({
  params: Promise.resolve({ repositoryId: repositoryIdValue, fileId: fileIdValue }),
});

describe("GET /api/repositories/[repositoryId]/files/[fileId]", () => {
  beforeEach(() => vi.clearAllMocks());

  it("requires valid path UUIDs and exactly one valid snapshotId", async () => {
    const url = `https://example.test/api/repositories/${repositoryId}/files/${fileId}?snapshotId=${snapshotId}`;
    expect((await GET(new Request(url), context("bad", fileId))).status).toBe(400);
    expect((await GET(new Request(url), context(repositoryId, "bad"))).status).toBe(400);
    expect((await GET(new Request(`https://example.test/api/repositories/${repositoryId}/files/${fileId}`), context())).status).toBe(400);
    expect((await GET(new Request(`${url}&snapshotId=${snapshotId}`), context())).status).toBe(400);
    expect((await GET(new Request(`https://example.test/api/repositories/${repositoryId}/files/${fileId}?snapshotId=bad`), context())).status).toBe(400);
    expect((await GET(new Request(`${url}&unexpected=1`), context())).status).toBe(400);
    expect(getRepositoryFileContent).not.toHaveBeenCalled();
  });

  it("returns pinned snapshot and allowlisted file content as JSON text with no-store", async () => {
    const source = "<script>not executed</script>\n// café 🌍";
    vi.mocked(getRepositoryFileContent).mockResolvedValue({
      kind: "found",
      value: {
        repositoryId,
        snapshot: { id: snapshotId, commitSha: "abc123", finishedAt: "2026-12-06T12:34:56.123456Z", fileCount: 1 },
        file: {
          id: fileId, path: "src/index.ts", language: "TypeScript", extension: ".ts", fileType: "source",
          sizeBytes: Buffer.byteLength(source, "utf8"), isEntryPoint: true, content: source,
        },
      },
    });
    const response = await GET(
      new Request(`https://example.test/api/repositories/${repositoryId}/files/${fileId}?snapshotId=${snapshotId}`),
      context(),
    );
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(body)).toMatchObject({ repositoryId, snapshot: { id: snapshotId }, file: { id: fileId, content: source } });
    expect(body).not.toContain("contentSha256");
    expect(body).not.toContain("content_sha256");
    expect(getRepositoryFileContent).toHaveBeenCalledWith({ repositoryId, fileId, snapshotId });
  });

  it("preserves an empty content string in the response", async () => {
    vi.mocked(getRepositoryFileContent).mockResolvedValue({
      kind: "found",
      value: {
        repositoryId,
        snapshot: { id: snapshotId, commitSha: null, finishedAt: "2026-12-06T12:34:56.123456Z", fileCount: 1 },
        file: {
          id: fileId, path: "empty.ts", language: "TypeScript", extension: ".ts", fileType: "source",
          sizeBytes: 0, isEntryPoint: false, content: "",
        },
      },
    });
    const response = await GET(
      new Request(`https://example.test/api/repositories/${repositoryId}/files/${fileId}?snapshotId=${snapshotId}`),
      context(),
    );
    await expect(response.json()).resolves.toMatchObject({ file: { content: "", sizeBytes: 0 } });
  });

  it("maps inaccessible content to generic 404 and database failures to sanitized 503", async () => {
    const request = new Request(`https://example.test/api/repositories/${repositoryId}/files/${fileId}?snapshotId=${snapshotId}`);
    vi.mocked(getRepositoryFileContent).mockResolvedValue({ kind: "not_found" });
    const missing = await GET(request, context());
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");

    vi.mocked(getRepositoryFileContent).mockRejectedValue(new Error("private database diagnostic"));
    const unavailable = await GET(request, context());
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).not.toContain("private database diagnostic");
  });
});
