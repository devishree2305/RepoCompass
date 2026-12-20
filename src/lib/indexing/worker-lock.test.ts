import { EventEmitter } from "node:events";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { acquireIndexingWorkerLock, INDEXING_WORKER_LOCK_KEY } from "./worker-lock";

function fixture(options: { locked?: boolean; held?: boolean; unlock?: boolean; failAt?: string } = {}) {
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
      void values;
      if (options.failAt && sql.includes(options.failAt)) throw new Error("private database detail");
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: options.locked ?? true }] };
      if (sql.includes("FROM pg_locks")) return { rows: [{ held: options.held ?? true }] };
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: options.unlock ?? true }] };
      return { rows: [] };
    });
  const client = Object.assign(new EventEmitter(), {
    query,
    release: vi.fn(),
  }) as unknown as PoolClient;
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pick<Pool, "connect">;
  return { client, pool, query };
}

describe("acquireIndexingWorkerLock", () => {
  it("acquires and verifies the advisory lock on its dedicated session", async () => {
    const mock = fixture();
    const result = await acquireIndexingWorkerLock(mock.pool);
    expect(result.kind).toBe("acquired");
    if (result.kind !== "acquired") return;

    expect(mock.client.query).toHaveBeenNthCalledWith(1,
      "SELECT pg_try_advisory_lock($1::integer, $2::integer) AS locked",
      [INDEXING_WORKER_LOCK_KEY.namespace, INDEXING_WORKER_LOCK_KEY.id]);
    await expect(result.lock.session.assertHeld()).resolves.toBe(true);
    expect(mock.query.mock.calls[1][0]).toContain("pg_locks");
    expect(mock.client.release).not.toHaveBeenCalled();
    await result.lock.release();
    expect(mock.query.mock.calls[2][0]).toContain("pg_advisory_unlock");
    expect(mock.client.release).toHaveBeenCalledOnce();
    expect(mock.client.listenerCount("error")).toBe(0);
  });

  it("releases the session when another process already owns the lock", async () => {
    const mock = fixture({ locked: false });
    await expect(acquireIndexingWorkerLock(mock.pool)).resolves.toEqual({ kind: "already_running" });
    expect(mock.client.release).toHaveBeenCalledOnce();
  });

  it("classifies a failed connection without logging driver details", async () => {
    const mock = fixture();
    vi.mocked(mock.pool.connect).mockRejectedValueOnce(
      Object.assign(new Error("private database detail"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(acquireIndexingWorkerLock(mock.pool)).resolves.toEqual({ kind: "database_failure" });
      expect(log.mock.calls).toEqual([["RepoCompass worker failure: stage=postgres_connection reason=certificate_verification_failed"]]);
      expect(mock.query).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it("discards the session if lock acquisition fails", async () => {
    const mock = fixture({ failAt: "pg_try_advisory_lock" });
    mock.query.mockRejectedValueOnce(Object.assign(new Error("private error"), { code: "42501" }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(acquireIndexingWorkerLock(mock.pool)).resolves.toEqual({ kind: "database_failure" });
      expect(mock.client.release).toHaveBeenCalledWith(true);
      expect(log.mock.calls).toEqual([["RepoCompass worker failure: stage=advisory_lock reason=permission_denied"]]);
    } finally { log.mockRestore(); }
  });

  it("discards rather than returning a session after ownership is lost or unlock fails", async () => {
    const lost = fixture({ held: false });
    const lostResult = await acquireIndexingWorkerLock(lost.pool);
    expect(lostResult.kind).toBe("acquired");
    if (lostResult.kind === "acquired") {
      await expect(lostResult.lock.session.assertHeld()).resolves.toBe(false);
      await lostResult.lock.release(true);
    }
    expect(lost.client.release).toHaveBeenCalledWith(true);

    const unlockFailure = fixture({ unlock: false });
    const unlockResult = await acquireIndexingWorkerLock(unlockFailure.pool);
    if (unlockResult.kind === "acquired") await unlockResult.lock.release();
    expect(unlockFailure.client.release).toHaveBeenCalledWith(true);
  });

  it("makes release idempotent", async () => {
    const mock = fixture();
    const result = await acquireIndexingWorkerLock(mock.pool);
    if (result.kind !== "acquired") throw new Error("Expected the lock to be acquired.");
    await result.lock.release();
    await result.lock.release();
    expect(mock.query.mock.calls.filter(([sql]) => String(sql).includes("pg_advisory_unlock"))).toHaveLength(1);
    expect(mock.client.release).toHaveBeenCalledOnce();
  });

  it("handles a dedicated connection error and discards without attempting to unlock", async () => {
    const mock = fixture();
    const onConnectionLost = vi.fn();
    const result = await acquireIndexingWorkerLock(mock.pool, onConnectionLost);
    if (result.kind !== "acquired") throw new Error("Expected the lock to be acquired.");

    expect(() => mock.client.emit("error", new Error("private socket diagnostic"))).not.toThrow();
    expect(onConnectionLost).toHaveBeenCalledOnce();
    await expect(result.lock.session.assertHeld()).resolves.toBe(false);
    expect(mock.query).toHaveBeenCalledOnce();
    await result.lock.release();
    expect(mock.client.release).toHaveBeenCalledWith(true);
    expect(mock.client.listenerCount("error")).toBe(0);
  });
});
