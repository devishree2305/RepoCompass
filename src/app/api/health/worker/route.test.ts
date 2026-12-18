import { describe, expect, it, vi } from "vitest";
import { isIndexingWorkerReady } from "../../../../lib/indexing/worker";
import { GET } from "./route";

vi.mock("../../../../lib/indexing/worker", () => ({ isIndexingWorkerReady: vi.fn() }));

describe("GET /api/health/worker", () => {
  it.each([true, false])("reports only generic worker readiness (%s)", async (ready) => {
    vi.mocked(isIndexingWorkerReady).mockReturnValue(ready);

    const response = GET();

    expect(response.status).toBe(ready ? 200 : 503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      status: ready ? "ok" : "unavailable",
      worker: ready ? "available" : "unavailable",
    });
  });
});
