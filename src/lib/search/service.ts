import type { PoolClient } from "pg";
import { getPool } from "../db/pool";
import { readApiError, readApiJson } from "../api/read-api";
import { cursorFor, type Search } from "./params";
import { explanationSourcePageSql, pageSql, scopeSql, sourceScopeSql, SOURCE_FILE_BYTES, SOURCE_PAGE_BYTES } from "./query";
import { sourceEvidence } from "./source-evidence";

const shared = globalThis as typeof globalThis & { repoCompassSearchSlots?: number };
const unavailable = () => readApiError(503, "service_unavailable");

const connectPool = () => getPool().connect();

export function search(s: Search, signal: AbortSignal, connect = connectPool) {
  return runSearch(s, signal, connect, false);
}

/** Internal retrieval may use a different first-page order and cannot paginate it. */
export async function searchExplanationPage(s: Search, signal: AbortSignal, connect = connectPool) {
  if (s.anchor !== null || !Number.isInteger(s.limit) || s.limit < 1 || s.limit > 5) {
    return readApiError(400, "invalid_request");
  }
  return runSearch(s, signal, connect, true);
}

async function runSearch(s: Search, signal: AbortSignal, connect: typeof connectPool, explanation: boolean) {
  if ((shared.repoCompassSearchSlots ?? 0) >= 2) return readApiJson({
    error: { code: "capacity_exceeded", message: "Search capacity is temporarily full." },
  }, 429);
  shared.repoCompassSearchSlots = (shared.repoCompassSearchSlots ?? 0) + 1;
  const deadline = performance.now() + 2000;
  let expired = false;
  let interrupt!: () => void;
  const interrupted = new Promise<Response>(resolve => {
    interrupt = () => { expired = true; resolve(unavailable()); };
  });
  const timer = setTimeout(interrupt, 2000);
  signal.addEventListener("abort", interrupt, { once: true });
  if (signal.aborted) interrupt();
  const remaining = () => {
    const ms = Math.floor(deadline - performance.now()) - 50;
    if (expired || ms < 1) throw new Error("Search expired");
    return ms;
  };

  async function execute() {
    let client: PoolClient | undefined;
    let active = false, discard = false;
    // The watchdog owns eviction if a transport or control command never settles.
    let released = false;
    function release(destroy: boolean) {
      if (released) return;
      released = true;
      try { client?.release(destroy); } catch { /* Do not leak release errors from the watchdog. */ }
      finally { shared.repoCompassSearchSlots!--; }
    }
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      remaining();
      client = await connect();
      remaining(); // A late checkout returns untouched via finally.
      watchdog = setTimeout(() => { expired = true; release(true); }, Math.max(1, deadline + 250 - performance.now()));
      discard = true;
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      active = true;
      discard = false;
      remaining();
      async function query(sql: string, values: unknown[]) {
        // Reserve time for the timeout-setting round trip. Never start a data
        // statement if its configured server timeout exceeds the time left.
        const ms = Math.min(750, remaining() - 100);
        if (ms < 1) throw new Error("Search expired");
        await client!.query("SELECT set_config('statement_timeout',$1,true)", [String(ms)]);
        if (remaining() < ms) throw new Error("Search expired");
        const result = await client!.query(sql, values);
        remaining();
        return result;
      }
      const symbol = s.mode === "symbol";
      const source = s.mode === "source";
      const pins = [s.repositoryId, s.snapshotId, ...(symbol ? [s.analysisRunId!] : [])];
      const scope = (await query(source ? sourceScopeSql : scopeSql(symbol), pins)).rows[0];
      let response: Response;
      if (!scope) response = readApiError(404, "not_found");
      else if (Number(scope.coverage.indexedFiles) > 1000 || (source && scope.bounded !== true)) response = unavailable();
      else {
        const statement = explanation && source ? explanationSourcePageSql : pageSql(s.mode, s.anchor !== null);
        const page = (await query(statement, [s.repositoryId, s.snapshotId, s.analysisRunId,
          s.q, s.language, s.directory, s.anchor, s.limit + 1])).rows[0];
        if (!page.bounded) response = unavailable();
        else if (!page.valid) response = readApiError(400, "invalid_request");
        else {
          const items = page.items.slice(0, s.limit);
          if (source) {
            let bytes = 0;
            for (const [index, item] of items.entries()) {
              const { content, ...metadata } = item;
              if (typeof content !== "string") throw new Error("Missing source text");
              const size = Buffer.byteLength(content);
              bytes += size;
              if (size > SOURCE_FILE_BYTES || bytes > SOURCE_PAGE_BYTES) throw new Error("Source budget exceeded");
              const evidence = sourceEvidence(content, s.q);
              if (!evidence) throw new Error("Source match unavailable");
              items[index] = { ...metadata, ...evidence };
            }
          }
          for (;;) {
            const last = items.at(-1);
            const nextCursor = (page.hasMore || items.length < page.items.length) && last ?
              (explanation ? "more" : cursorFor(s, symbol ? last.symbolId : last.fileId)) : null;
            const body = { repositoryId: s.repositoryId, snapshotId: s.snapshotId, commitSha: scope.commit_sha,
              analysisRunId: s.analysisRunId, mode: s.mode, filters: { language: s.language, directory: s.directory },
              coverage: scope.coverage, items, nextCursor };
            if (Buffer.byteLength(JSON.stringify(body)) <= 128 * 1024) { response = readApiJson(body); break; }
            if (items.length <= 1) throw new Error("Response budget exceeded");
            items.pop();
          }
        }
      }
      remaining();
      discard = true;
      await client.query("COMMIT");
      active = false;
      discard = false;
      remaining();
      return response;
    } catch {
      if (active && !discard && !released) {
        try { await client!.query("ROLLBACK"); } catch { discard = true; }
      }
      return unavailable();
    } finally {
      clearTimeout(watchdog);
      release(discard);
      clearTimeout(timer);
      signal.removeEventListener("abort", interrupt);
    }
  }
  // Only the HTTP response races. execute retains the slot and owns all SQL cleanup.
  return Promise.race([execute(), interrupted]);
}
