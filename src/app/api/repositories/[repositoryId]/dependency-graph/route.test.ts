import { beforeEach, describe, expect, it, vi } from "vitest";
const read = vi.hoisted(() => vi.fn());
vi.mock("../../../../../lib/analysis/read-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../../../lib/analysis/read-api")>()), getDependencyGraph: read }));
import { GET } from "./route";
const repo = "123e4567-e89b-12d3-a456-426614174000", snap = "123e4567-e89b-12d3-a456-426614174001", run = "123e4567-e89b-12d3-a456-426614174002";
describe("dependency graph route", () => {
  beforeEach(() => read.mockReset());
  it("enforces graph bounds and returns graph response", async () => {
    expect((await GET(new Request(`http://local/api?snapshotId=${snap}&analysisRunId=${run}&edgeLimit=2001`), { params: Promise.resolve({ repositoryId: repo }) })).status).toBe(400);
    read.mockResolvedValue({ kind: "ok", value: { graph: { nodes: [], edges: [], cycles: [], truncation: { truncated: false } } } });
    const response = await GET(new Request(`http://local/api?snapshotId=${snap}&analysisRunId=${run}`), { params: Promise.resolve({ repositoryId: repo }) });
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store"); expect(await response.json()).toMatchObject({ analysis: { graph: { nodes: [], edges: [] } } });
  });
});
