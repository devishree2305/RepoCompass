import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPool } from "../../../../lib/db/pool";
import { GET } from "./route";

vi.mock("../../../../lib/db/pool", () => ({
  getPool: vi.fn(),
}));

describe("GET /api/health/database", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns a generic available response when SELECT 1 succeeds", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ connected: 1 }] });
    vi.mocked(getPool).mockReturnValue({ query } as unknown as ReturnType<typeof getPool>);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      database: "available",
    });
    expect(query).toHaveBeenCalledWith({ text: "SELECT 1 AS connected", query_timeout: 1_000 });
  });

  it("returns a generic unavailable response when the query fails", async () => {
    const query = vi.fn().mockRejectedValue(new Error("private connection diagnostic"));
    vi.mocked(getPool).mockReturnValue({ query } as unknown as ReturnType<typeof getPool>);

    const response = await GET();
    const payload = await response.json();

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(payload).toEqual({ status: "unavailable", database: "unavailable" });
    expect(JSON.stringify(payload)).not.toContain("private connection diagnostic");
  });
});
