import { beforeEach, describe, expect, it, vi } from "vitest";
const read = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../../lib/analysis/read-api", () => ({ getFileDependencies: read }));
import { GET } from "./route";
const repo = "123e4567-e89b-12d3-a456-426614174000", file = "123e4567-e89b-12d3-a456-426614174001", snap = "123e4567-e89b-12d3-a456-426614174002", run = "123e4567-e89b-12d3-a456-426614174003";
describe("file dependencies route", () => {
  beforeEach(() => read.mockReset());
  it("requires an explicit direction and returns a bounded page", async () => {
    expect((await GET(new Request(`http://local/api?snapshotId=${snap}&analysisRunId=${run}`), { params: Promise.resolve({ repositoryId: repo, fileId: file }) })).status).toBe(400);
    read.mockResolvedValue({ kind: "ok", value: { items: [], nextCursor: null } });
    const response = await GET(new Request(`http://local/api?snapshotId=${snap}&analysisRunId=${run}&direction=incoming`), { params: Promise.resolve({ repositoryId: repo, fileId: file }) });
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store"); expect(await response.json()).toMatchObject({ fileId: file, direction: "incoming", items: [] });
  });
  it("rejects malformed IDs and maps missing scope", async () => {
    expect((await GET(new Request(`http://local/api?snapshotId=${snap}&analysisRunId=${run}&direction=outgoing`), { params: Promise.resolve({ repositoryId: repo, fileId: "bad" }) })).status).toBe(400);
    read.mockResolvedValue({ kind: "not_found" });
    expect((await GET(new Request(`http://local/api?snapshotId=${snap}&analysisRunId=${run}&direction=outgoing`), { params: Promise.resolve({ repositoryId: repo, fileId: file }) })).status).toBe(404);
  });
});
