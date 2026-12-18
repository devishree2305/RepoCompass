import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reserveGroq, reserveSubmission } from "./admission";

const { connect, query, release } = vi.hoisted(() => ({
  connect: vi.fn(), query: vi.fn(), release: vi.fn(),
}));
vi.mock("./pool", () => ({ getPool: () => ({ connect }) }));

const events = new EventEmitter();
beforeEach(() => {
  vi.resetAllMocks();
  connect.mockResolvedValue(Object.assign(events, {
    query: (config: { text: string; values: unknown[]; query_timeout: number }) =>
      query(config.text, config.values, config.query_timeout),
    release,
  }));
  query.mockImplementation(async (sql: string) => ({ command: sql, rowCount: 1 }));
});

describe("persistent admission", () => {
  it("contains socket loss at commit, bounds query reads and discards the client", async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql === "COMMIT") events.emit("error", new Error("private socket detail"));
      return { command: sql, rowCount: 1 };
    });
    expect(await reserveGroq(1)).toBe("unavailable");
    expect(query.mock.calls.every(([, , ms]) => ms > 0 && ms <= 2500)).toBe(true);
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
    expect(events.listenerCount("error")).toBe(0);
  });

  it("stops a cancelled reservation before any subsequent statement", async () => {
    const controller = new AbortController();
    query.mockImplementationOnce(async () => { controller.abort(); });
    expect(await reserveSubmission(controller.signal)).toBe("unavailable");
    expect(query).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
    expect(await reserveGroq(1, controller.signal)).toBe("unavailable");
    expect(connect).toHaveBeenCalledOnce();
  });

  it("takes a transaction lock before accounting and commits before granting access", async () => {
    expect(await reserveGroq(3600)).toBe("allowed");
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements).toEqual([
      "BEGIN ISOLATION LEVEL READ COMMITTED", expect.stringContaining("statement_timeout"),
      expect.stringContaining("lock_timeout"), expect.stringContaining("pg_advisory_xact_lock"),
      expect.stringContaining("LIMIT 50"), expect.stringContaining("INSERT INTO"), "COMMIT",
    ]);
    expect(query.mock.calls[5][1]).toEqual(["groq", 3600, 50, 5, 190000, 7600]);
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("uses a separate submission budget and returns a denial on zero inserts", async () => {
    query.mockImplementation(async (sql: string) => ({ command: sql, rowCount: 0 }));
    expect(await reserveSubmission()).toBe("limited");
    expect(query.mock.calls[5][1]).toEqual(["submission", 0, 12, 2, 0, 0]);
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(["pg_advisory", "DELETE", "INSERT", "COMMIT"])("fails closed on %s failure", async stage => {
    query.mockImplementation(async (sql: string) => {
      if (sql.includes(stage) || sql === "ROLLBACK") throw new Error("private database detail");
      return { command: sql, rowCount: 1 };
    });
    expect(await reserveGroq(3000)).toBe("unavailable");
    expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("rejects invalid charges and unavailable checkout", async () => {
    for (const units of [0, -1, 0.5, 7601, NaN]) expect(await reserveGroq(units)).toBe("unavailable");
    expect(connect).not.toHaveBeenCalled();
    connect.mockRejectedValueOnce(new Error("private database detail"));
    expect(await reserveSubmission()).toBe("unavailable");
    expect(release).not.toHaveBeenCalled();
  });
});
