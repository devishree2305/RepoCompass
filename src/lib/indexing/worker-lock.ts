import type { Pool, PoolClient } from "pg";
import type { AcquiredWorkerLockSession } from "./lifecycle";
import { classifyStartupFailure, reportStartupFailure } from "../db/startup-diagnostics";

export const INDEXING_WORKER_LOCK_KEY = Object.freeze({
  namespace: 1_381_256_275,
  id: 1,
});

export interface HeldIndexingWorkerLock {
  client: PoolClient;
  session: AcquiredWorkerLockSession;
  release(discard?: boolean): Promise<void>;
}

export type AcquireIndexingWorkerLockResult =
  | { kind: "acquired"; lock: HeldIndexingWorkerLock }
  | { kind: "already_running" }
  | { kind: "database_failure" };

/** Acquire a process-wide session advisory lock on a dedicated checked-out client. */
export async function acquireIndexingWorkerLock(
  pool: Pick<Pool, "connect">,
  onConnectionLost: () => void = () => undefined,
): Promise<AcquireIndexingWorkerLockResult> {
  let client: PoolClient | undefined;
  let connectionLost = false;
  function handleConnectionError() {
    if (connectionLost) return;
    connectionLost = true;
    onConnectionLost();
  }
  try {
    client = await pool.connect();
    // pg-pool removes its idle error listener for a checked-out client. This
    // dedicated connection stays checked out while the worker fetches files.
    client.on("error", handleConnectionError);
    const result = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1::integer, $2::integer) AS locked",
      [INDEXING_WORKER_LOCK_KEY.namespace, INDEXING_WORKER_LOCK_KEY.id],
    );
    if (connectionLost) throw new Error("Worker connection lost.");
    if (result.rows[0]?.locked !== true) {
      client.release();
      client.off("error", handleConnectionError);
      return { kind: "already_running" };
    }

    let released = false;
    const lockClient = client;
    const session: AcquiredWorkerLockSession = {
      client: lockClient,
      assertHeld: async () => {
        if (connectionLost || released) return false;
        const ownership = await lockClient.query<{ held: boolean }>(
          `
            SELECT EXISTS (
              SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory'
                AND pid = pg_backend_pid()
                AND classid = $1::oid
                AND objid = $2::oid
                AND objsubid = 2
                AND granted
            ) AS held
          `,
          [INDEXING_WORKER_LOCK_KEY.namespace, INDEXING_WORKER_LOCK_KEY.id],
        );
        return !connectionLost && !released && ownership.rows[0]?.held === true;
      },
    };

    return {
      kind: "acquired",
      lock: {
        client: lockClient,
        session,
        async release(discard = false) {
          if (released) return;
          released = true;
          discard ||= connectionLost;
          if (!discard) {
            try {
              const unlocked = await lockClient.query<{ unlocked: boolean }>(
                "SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked",
                [INDEXING_WORKER_LOCK_KEY.namespace, INDEXING_WORKER_LOCK_KEY.id],
              );
              if (connectionLost || unlocked.rows[0]?.unlocked !== true) discard = true;
            } catch {
              discard = true;
            }
          }
          try {
            if (discard) lockClient.release(true);
            else lockClient.release();
            lockClient.off("error", handleConnectionError);
          } catch {
            // Cleanup errors are intentionally not surfaced.
          }
        },
      },
    };
  } catch (error) {
    reportStartupFailure(client ? "advisory_lock" : "postgres_connection",
      connectionLost ? "connection_lost" : classifyStartupFailure(error));
    try {
      client?.release(true);
      client?.off("error", handleConnectionError);
    } catch {
      // A failed lock session is discarded without exposing driver errors.
    }
    return { kind: "database_failure" };
  }
}
