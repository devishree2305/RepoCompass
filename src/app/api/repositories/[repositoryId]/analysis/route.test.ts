import { beforeEach, describe, expect, it, vi } from "vitest";
const read = vi.hoisted(() => vi.fn());
vi.mock("../../../../../lib/analysis/read-api", () => ({ getAnalysisStatus: read }));
import { GET } from "./route";
const repositoryId = "123e4567-e89b-12d3-a456-426614174000", snapshotId = "123e4567-e89b-12d3-a456-426614174001";
describe("analysis status route", () => {
  beforeEach(() => read.mockReset());
  it("requires snapshotId and returns sanitized no-store status", async () => {
    const bad = await GET(new Request(`http://local/api?unknown=1`), { params: Promise.resolve({ repositoryId }) });
    expect(bad.status).toBe(400);
    read.mockResolvedValue({ kind: "ok", value: { snapshot: { id: snapshotId }, runs: [], recommendedPublishedRunId: null } });
    const response = await GET(new Request(`http://local/api? snapshotId=${snapshotId}`.replace("? ", "?")), { params: Promise.resolve({ repositoryId }) });
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ analysis: { snapshot: { id: snapshotId }, runs: [] } });
  });
  it("maps inaccessible snapshots and database errors", async () => {
    read.mockResolvedValueOnce({ kind: "not_found" }).mockResolvedValueOnce({ kind: "database_failure" });
    expect((await GET(new Request(`http://local/api?snapshotId=${snapshotId}`), { params: Promise.resolve({ repositoryId }) })).status).toBe(404);
    expect((await GET(new Request(`http://local/api?snapshotId=${snapshotId}`), { params: Promise.resolve({ repositoryId }) })).status).toBe(503);
  });
});
