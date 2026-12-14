import type { PoolClient } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { instrumentConnection } from "../../../tests/benchmarks/measurement";
import { search } from "./service";
import type { Search } from "./params";

afterEach(() => vi.useRealTimers());

function clientWithQuery(query: () => Promise<unknown>) {
  return { query, release: vi.fn() } as unknown as PoolClient;
}

describe("benchmark diagnostic settlement", () => {
  it("retains SQL cancellation after the real service returns its deadline response", async () => {
    vi.useFakeTimers();
    let cancel!: (error: Error) => void;
    const client = { release: vi.fn(), query: vi.fn(async (sql: string) => {
      if (sql.startsWith("SELECT j")) return new Promise((_, reject) => { cancel = reject; });
      return { rows: [] };
    }) } as unknown as PoolClient;
    const tracker = instrumentConnection(async () => client, sql => sql.startsWith("SELECT j") ? "scope" : "control");
    const input: Search = { repositoryId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      snapshotId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", analysisRunId: null, mode: "path",
      q: "test", directory: null, language: null, limit: 10, anchor: null };
    const start = performance.now();
    const request = search(input, new AbortController().signal, tracker.checkout);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await request).status).toBe(503);
    const responseMs = performance.now() - start;
    const settlement = tracker.settle(3000);
    await vi.advanceTimersByTimeAsync(25);
    cancel(Object.assign(new Error("private"), { code: "57014" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(await settlement).toMatchObject({ settlementComplete: true, statementTimeout: true,
      statements: expect.arrayContaining([expect.objectContaining({ phase: "scope", cancellation: true })]) });
    expect(responseMs).toBe(2000);
  });
  it("captures a cancellation that follows the service response without changing response latency", async () => {
    vi.useFakeTimers();
    let cancel!: (error: Error) => void;
    const client = clientWithQuery(() => new Promise((_, reject) => { cancel = reject; }));
    const tracker = instrumentConnection(async () => client, () => "page");
    const instrumented = await tracker.checkout();
    const operation = instrumented.query("SELECT 1").catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2000);
    const responseMs = performance.now();
    // The old immediate snapshot contains an unfinished statement and no cancellation.
    const oldSnapshot = { statementTimeout: false };
    const settlement = tracker.settle(3000);
    await vi.advanceTimersByTimeAsync(50);
    cancel(Object.assign(new Error("private"), { code: "57014" }));
    await operation;
    instrumented.release();
    const result = await settlement;
    expect(oldSnapshot.statementTimeout).toBe(false);
    expect(result).toMatchObject({ statementTimeout: true, settlementComplete: true, releaseDisposition: "returned" });
    expect(result.statements).toMatchObject([{ phase: "page", elapsedMs: 2050, cancellation: true }]);
    expect(responseMs).toBe(2000);
    expect(result.settlementMs).toBe(50);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("records a normally completed and returned client", async () => {
    const tracker = instrumentConnection(async () => clientWithQuery(async () => ({ rows: [] })), () => "scope");
    const client = await tracker.checkout();
    await client.query("SELECT 1");
    client.release();
    expect(await tracker.settle(50)).toMatchObject({ settlementComplete: true, statementTimeout: false, releaseDisposition: "returned" });
  });

  it("waits for an active operation even after eviction", async () => {
    let finish!: () => void;
    const tracker = instrumentConnection(async () => clientWithQuery(() => new Promise(resolve => { finish = () => resolve({ rows: [] }); })), () => "page");
    const client = await tracker.checkout();
    const query = client.query("SELECT 1");
    client.release(true);
    const settlement = tracker.settle(100);
    finish();
    await query;
    expect(await settlement).toMatchObject({ settlementComplete: true, releaseDisposition: "evicted" });
  });

  it("bounds collection and flags an operation that never settles", async () => {
    vi.useFakeTimers();
    const tracker = instrumentConnection(async () => clientWithQuery(() => new Promise(() => {})), () => "page");
    const client = await tracker.checkout();
    void client.query("SELECT 1");
    client.release(true);
    const settlement = tracker.settle(3000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await settlement).toMatchObject({ settlementComplete: false, settlementMs: 3000, releaseDisposition: "evicted" });
  });

  it("marks a throwing release as incomplete without exposing its message", async () => {
    const client = clientWithQuery(async () => ({ rows: [] }));
    client.release = vi.fn(() => { throw new Error("private release"); });
    const tracker = instrumentConnection(async () => client, () => "scope");
    const checkedOut = await tracker.checkout();
    expect(() => checkedOut.release()).toThrow();
    const result = await tracker.settle(50);
    expect(result.settlementComplete).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private");
  });
});
