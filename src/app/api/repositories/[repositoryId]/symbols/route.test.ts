import { beforeEach, describe, expect, it, vi } from "vitest";
const read = vi.hoisted(() => vi.fn());
vi.mock("../../../../../lib/analysis/read-api", () => ({ getAnalysisSymbols: read }));
import { GET } from "./route";
const repo = "123e4567-e89b-12d3-a456-426614174000", snap = "123e4567-e89b-12d3-a456-426614174001", run = "123e4567-e89b-12d3-a456-426614174002";
describe("symbols route", () => {
  beforeEach(() => read.mockReset());
  it("requires explicit snapshot and run and returns allowlisted page", async () => {
    expect((await GET(new Request(`http://local/api?analysisRunId=${run}`), { params: Promise.resolve({ repositoryId: repo }) })).status).toBe(400);
    read.mockResolvedValue({ kind: "ok", value: { items: [{ name: "f" }], nextCursor: null } });
    const response = await GET(new Request(`http://local/api?snapshotId=${snap}&analysisRunId=${run}`), { params: Promise.resolve({ repositoryId: repo }) });
    expect(response.headers.get("cache-control")).toBe("no-store"); expect(await response.json()).toMatchObject({ repositoryId: repo, snapshotId: snap, analysisRunId: run, items: [{ name: "f" }] });
  });
  it("maps out-of-scope published runs to 404", async () => { read.mockResolvedValue({ kind: "not_found" }); expect((await GET(new Request(`http://local/api?snapshotId=${snap}&analysisRunId=${run}`), { params: Promise.resolve({ repositoryId: repo }) })).status).toBe(404); });
});
