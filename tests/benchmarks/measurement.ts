import type { PoolClient } from "pg";

export interface Statement {
  phase: string;
  elapsedMs?: number;
  cancellation?: boolean;
  failure?: string;
}

export function instrumentConnection(connect: () => Promise<PoolClient>, classify: (sql: string) => string) {
  const statements: Statement[] = [];
  let checkoutMs = 0;
  let checkoutStarted = false;
  let checkoutComplete = false;
  let acquired = false;
  let released = false;
  let releaseFailed = false;
  let releaseDisposition: "returned" | "evicted" | undefined;
  let active = 0;
  let notify: (() => void) | undefined;
  const changed = () => notify?.();

  async function checkout() {
    checkoutStarted = true;
    const start = performance.now();
    let client: PoolClient;
    try {
      client = await connect();
      acquired = true;
    } finally {
      checkoutMs = performance.now() - start;
      checkoutComplete = true;
      changed();
    }
    return new Proxy(client, {
      get(target, key) {
        if (key === "query") return async (sql: string, values?: unknown[]) => {
          const statement: Statement = { phase: classify(sql) };
          statements.push(statement);
          active++;
          const started = performance.now();
          try {
            return await target.query(sql, values);
          } catch (error) {
            const code = typeof error === "object" && error && "code" in error ? error.code : undefined;
            statement.failure = code === "57014" ? "statement_canceled" :
              typeof code === "string" && code.startsWith("08") ? "connection_failure" : "query_failed";
            statement.cancellation = code === "57014";
            throw error;
          } finally {
            statement.elapsedMs = performance.now() - started;
            active--;
            changed();
          }
        };
        if (key === "release") return (destroy?: boolean | Error) => {
          try {
            target.release(destroy);
            releaseDisposition = destroy ? "evicted" : "returned";
          } catch (error) {
            releaseFailed = true;
            throw error;
          } finally {
            released = true;
            changed();
          }
        };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  async function settle(timeoutMs: number) {
    const start = performance.now();
    const complete = () => checkoutStarted ? checkoutComplete && (!acquired || released) && active === 0 : true;
    if (!complete()) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { notify = undefined; resolve(); }, timeoutMs);
        notify = () => {
          if (complete()) {
            clearTimeout(timer);
            notify = undefined;
            resolve();
          }
        };
      });
    }
    return {
      settlementMs: performance.now() - start,
      settlementComplete: complete() && !releaseFailed,
      releaseDisposition,
      checkoutMs,
      sqlMs: statements.reduce((total, statement) => total + (statement.elapsedMs ?? 0), 0),
      statementTimeout: statements.some(statement => statement.cancellation),
      statements: statements.map(statement => ({ ...statement })),
    };
  }
  return { checkout, settle };
}
