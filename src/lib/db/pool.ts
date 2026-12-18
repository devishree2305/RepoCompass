import { Pool } from "pg";

type GlobalWithRepoCompassPool = typeof globalThis & {
  __repoCompassPool?: Pool;
};

const globalWithPool = globalThis as GlobalWithRepoCompassPool;

export function getPool(): Pool {
  if (globalWithPool.__repoCompassPool) {
    return globalWithPool.__repoCompassPool;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString?.trim()) {
    throw new Error("DATABASE_URL is required to connect to PostgreSQL.");
  }

  const pool = new Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 10_000,
  });

  // pg-pool removes its idle listener during checkout. A socket failure can
  // both reject a query and emit an error. Keep the event out of the process
  // exception logger even for short-lived read clients. Query failures still
  // propagate and the worker separately observes loss of its lock session.
  pool.on("connect", client => client.on("error", () => {}));
  // Handle idle-client errors without logging connection details or raw errors.
  pool.on("error", () => {
    console.error("Unexpected idle PostgreSQL pool error.");
  });

  globalWithPool.__repoCompassPool = pool;
  return pool;
}
