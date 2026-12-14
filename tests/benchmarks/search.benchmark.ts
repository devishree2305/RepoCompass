import { createHash, randomInt, randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { it } from "vitest";
import { completeIndexingJob, persistIndexingFileBatch } from "../../src/lib/indexing/lifecycle";
import type { Search } from "../../src/lib/search/params";
import { cursorFor, parseSearch } from "../../src/lib/search/params";
import { pageSql, scopeSql, sourceScopeSql, SOURCE_FILE_BYTES, SOURCE_SNAPSHOT_BYTES } from "../../src/lib/search/query";
import { search } from "../../src/lib/search/service";
import { legacySymbolPageSql } from "./legacy-symbol-page";
import { instrumentConnection, type Statement } from "./measurement";

const SCENARIO_REPEATS = 20;
const P95_TARGET_MS = 500;
const DIAGNOSTIC_SETTLEMENT_MS = 3000;

function planFailure(error: unknown) {
  const code = typeof error === "object" && error && "code" in error ? error.code : undefined;
  if (code === "57014") return "statement_canceled";
  if (typeof code === "string" && code.startsWith("08")) return "connection_failure";
  return "plan_query_failed";
}

async function capturePlan(client: PoolClient, directory: string, label: string, sql: string,
  values: unknown[], options: { analyze: boolean; timeoutMs: number }) {
  let diagnostic: { plan: unknown } | { failure: string };
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SELECT set_config('statement_timeout',$1,true)", [String(options.timeoutMs)]);
    const format = options.analyze ? "ANALYZE, BUFFERS, SETTINGS, FORMAT JSON" : "SETTINGS, FORMAT JSON";
    const result = await client.query(`EXPLAIN (${format}) ${sql}`, values);
    diagnostic = { plan: result.rows[0]["QUERY PLAN"] };
  } catch (error) {
    diagnostic = { failure: planFailure(error) };
  } finally { await client.query("ROLLBACK"); }
  await writeFile(join(directory, label + ".json"), JSON.stringify({ label, ...options, ...diagnostic }, null, 2));
  console.log(JSON.stringify({ label, ...("failure" in diagnostic ? diagnostic : { planCaptured: true }) }));
}

async function diagnoseSymbols(client: PoolClient, directory: string, scope: string[]) {
  for (const statistics of ["as-seeded", "after-analyze"] as const) {
    if (statistics === "after-analyze") {
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL statement_timeout='5000ms'");
        await client.query("ANALYZE repositories, indexing_jobs, repository_files, analysis_runs, analysis_symbols");
        await client.query("COMMIT");
      } catch {
        await client.query("ROLLBACK");
        console.log(JSON.stringify({ statistics, failure: "fixture_analyze_failed" }));
        return;
      }
    }
    const settings = await client.query(`SELECT name, setting, unit FROM pg_settings
      WHERE name IN ('server_version','work_mem','jit','jit_above_cost','plan_cache_mode','random_page_cost','effective_cache_size')
      ORDER BY name`);
    const statisticsRows = await client.query(`SELECT relname,n_live_tup,n_dead_tup,n_mod_since_analyze,
      last_analyze,last_autoanalyze FROM pg_stat_user_tables
      WHERE relname IN ('repositories','indexing_jobs','repository_files','analysis_runs','analysis_symbols') ORDER BY relname`);
    await writeFile(join(directory, `planner-${statistics}.json`),
      JSON.stringify({ settings: settings.rows, statistics: statisticsRows.rows }, null, 2));
    for (const [version, sql] of [["baseline", legacySymbolPageSql], ["optimized", pageSql("symbol")]] as const) {
      for (const [scenario, q] of [["broad", "needle"], ["selective", "needle-0079"], ["none", "unmatched"]]) {
        const values = [...scope, q, null, null, null, 21];
        const label = `symbol-${statistics}-${version}-${scenario}`;
        await capturePlan(client, directory, label + "-estimate", sql, values, { analyze: false, timeoutMs: 5000 });
        await capturePlan(client, directory, label + "-actual", sql, values, { analyze: true, timeoutMs: 5000 });
      }
    }
  }
}

function benchmarkUrl() {
  if (process.env.REPOCOMPASS_RUN_SEARCH_BENCHMARK !== "1") throw new Error("Explicit benchmark opt-in required.");
  const value = process.env.REPOCOMPASS_SEARCH_BENCHMARK_URL;
  let url: URL;
  try { url = new URL(value ?? ""); } catch { throw new Error("Set the dedicated benchmark database URL."); }
  if (!value || !["postgres:", "postgresql:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/repocompass_search_bench" || url.search || url.hash) {
    throw new Error("The benchmark requires a local disposable repocompass_search_bench database.");
  }
  return value;
}

async function seed(pool: Pool, repositoryId: string, snapshotId: string, runId: string) {
  const writerJob = randomUUID();
  await pool.query(`INSERT INTO indexing_jobs (id,repository_id,status,commit_sha,files_total,files_processed,started_at,finished_at)
    VALUES ($1,$2,'succeeded',repeat('a',40),1000,1000,now(),now()), ($3,$2,'running',repeat('b',40),200,0,now(),NULL)`,
  [snapshotId, repositoryId, writerJob]);
  await pool.query(`WITH sizes AS (
      SELECT n, CASE WHEN n<=64 THEN $2::int ELSE ($3::int-64*$2::int)/936
        + CASE WHEN n-64<=($3::int-64*$2::int)%936 THEN 1 ELSE 0 END END AS bytes FROM generate_series(1,1000) n
    ), files AS (SELECT n,bytes,'needle-'||lpad(n::text,4,'0')||repeat('x',bytes-11) AS body FROM sizes)
    INSERT INTO repository_files (id,indexing_job_id,path,extension,file_type,language,size_bytes,content,content_sha256)
    SELECT gen_random_uuid(),$1,'src/needle-'||lpad(n::text,4,'0')||'.ts','.ts','source','TypeScript',bytes,
      body,encode(sha256(convert_to(body,'UTF8')),'hex') FROM files`, [snapshotId, SOURCE_FILE_BYTES, SOURCE_SNAPSHOT_BYTES]);
  await pool.query(`INSERT INTO analysis_runs (id,repository_id,snapshot_id,pipeline_version,parser_version,status,
    files_total,files_processed,files_analyzed,symbols_total,coverage_complete,coverage_report,started_at,finished_at)
    VALUES ($1,$2,$3,'benchmark','benchmark','succeeded',250,250,250,20000,true,'{}',now(),now())`, [runId, repositoryId, snapshotId]);
  await pool.query(`INSERT INTO analysis_file_results (id,run_id,snapshot_id,file_id,outcome,parser_language,parser_script_kind,symbol_count)
    SELECT gen_random_uuid(),$1,$2,id,'parsed','typescript','ts',80 FROM repository_files
    WHERE indexing_job_id=$2 ORDER BY path COLLATE "C" LIMIT 250`, [runId, snapshotId]);
  await pool.query(`INSERT INTO analysis_symbols (id,run_id,snapshot_id,file_id,file_result_id,ordinal,name,kind,export_metadata,
    start_offset,end_offset,start_line,start_column,end_line,end_column)
    SELECT gen_random_uuid(),r.run_id,r.snapshot_id,r.file_id,r.id,n,'needle-'||lpad(n::text,4,'0'),'variable','{}',n,n+1,1,n+1,1,n+2
    FROM analysis_file_results r CROSS JOIN generate_series(0,79) n WHERE r.run_id=$1`, [runId]);
  return writerJob;
}

it("measures maximum-snapshot search and concurrent synthetic indexing", async () => {
  const pool = new Pool({ connectionString: benchmarkUrl(), max: 5, connectionTimeoutMillis: 3000 });
  const repositoryId = randomUUID(), snapshotId = randomUUID(), runId = randomUUID();
  let guard;
  let ownsFixture = false;
  const failures: string[] = [];
  try {
    guard = await pool.connect();
    const identity = await guard.query("SELECT current_database() AS name, pg_try_advisory_lock(764237819) AS locked");
    if (identity.rows[0].name !== "repocompass_search_bench" || !identity.rows[0].locked) throw new Error("Benchmark database identity or lock check failed.");
    if ((await guard.query("SELECT EXISTS(SELECT 1 FROM repositories) AS populated")).rows[0].populated) {
      throw new Error("Use a freshly migrated empty benchmark database.");
    }
    await pool.query("INSERT INTO repositories (id,github_repo_id,owner,name,canonical_full_name) VALUES ($1,$2,'search-bench',$3,'search-bench/'||$3)",
      [repositoryId, String(randomInt(1, 2 ** 40)), repositoryId]);
    ownsFixture = true;
    const writerJob = await seed(pool, repositoryId, snapshotId, runId);
    const { rows: [fixture] } = await pool.query(`SELECT count(*)::int AS files, sum(octet_length(content))::int AS bytes,
      max(octet_length(content)) AS "largestFile",
      (SELECT count(*)::int FROM analysis_symbols WHERE run_id=$2 AND snapshot_id=$1) AS symbols
      FROM repository_files WHERE indexing_job_id=$1`, [snapshotId, runId]);
    if (fixture.files !== 1000 || fixture.bytes !== SOURCE_SNAPSHOT_BYTES ||
        fixture.largestFile !== SOURCE_FILE_BYTES || fixture.symbols !== 20000) {
      throw new Error("Benchmark fixture did not reach the configured bounds.");
    }
    const directory = await mkdtemp(join(tmpdir(), "repocompass-search-"));
    console.log(JSON.stringify({ reportDirectory: directory, fixture }));
    const measurements: Array<{ label: string; ms: number; checkoutMs: number; sqlMs: number; status: number;
      statementTimeout: boolean; statements: Statement[]; settlementMs: number; settlementComplete: boolean;
      releaseDisposition?: "returned" | "evicted" }> = [];
    const pendingMeasurements: Promise<void>[] = [];
    const makeUrl = (mode: Search["mode"], q: string) => {
      const url = new URL("http://localhost/search");
      url.search = new URLSearchParams({ snapshotId, mode, q, limit: "20" }).toString();
      if (mode === "symbol") url.searchParams.set("analysisRunId", runId);
      return url;
    };
    async function measure(url: URL, label: string) {
      const input = parseSearch(repositoryId, url)!;
      const start = performance.now();
      const pageStatement = pageSql(input.mode, input.anchor !== null);
      const scopeStatement = input.mode === "source" ? sourceScopeSql : scopeSql(input.mode === "symbol");
      const tracker = instrumentConnection(() => pool.connect(), sql =>
        sql === pageStatement ? "page" : sql === scopeStatement ? "scope" :
          sql.startsWith("BEGIN") ? "begin" : sql.startsWith("SELECT set_config") ? "timeout_setup" :
          sql === "COMMIT" ? "commit" : sql === "ROLLBACK" ? "rollback" : "other");
      const response = await search(input, new AbortController().signal, tracker.checkout);
      const responseMs = performance.now() - start;
      const page = await response.json();
      pendingMeasurements.push(tracker.settle(DIAGNOSTIC_SETTLEMENT_MS).then(details => {
        measurements.push({ label, ms: responseMs, status: response.status, ...details });
      }));
      return page.nextCursor as string | null | undefined;
    }
    if (process.env.REPOCOMPASS_SEARCH_BENCHMARK_DIAGNOSTICS === "1") {
      const broad = makeUrl("symbol", "needle");
      const input = parseSearch(repositoryId, broad)!;
      // All fixture symbols match the broad prefix and have the same relevance tier.
      // Derive the real first-page boundary even if every first-page request fails.
      const anchor = await guard.query(`SELECT s.id FROM analysis_symbols s JOIN repository_files f
        ON f.id=s.file_id AND f.indexing_job_id=s.snapshot_id
        WHERE s.run_id=$1 AND s.snapshot_id=$2
        ORDER BY f.path COLLATE "C",s.start_offset,s.id OFFSET 19 LIMIT 1`, [runId, snapshotId]);
      const next = new URL(broad);
      next.searchParams.set("cursor", cursorFor(input, anchor.rows[0].id));
      for (let attempt = 1; attempt <= 4; attempt++) {
        await measure(broad, "symbol/broad/first");
        await measure(next, "symbol/broad/continuation");
      }
      await Promise.all(pendingMeasurements);
      await writeFile(join(directory, "symbol-service-timings.json"), JSON.stringify(measurements, null, 2));
      for (let attempt = 1; attempt <= 2; attempt++) {
        for (const continuation of [false, true]) {
          await capturePlan(guard, directory, `symbol-750ms-${continuation ? "continuation" : "first"}-${attempt}`,
            pageSql("symbol", continuation),
            [repositoryId, snapshotId, runId, "needle", null, null, continuation ? anchor.rows[0].id : null, 21],
            { analyze: true, timeoutMs: 750 });
        }
      }
      await diagnoseSymbols(guard, directory, [repositoryId, snapshotId, runId]);
      console.log(JSON.stringify({ diagnosticsCompleted: true, performanceAcceptance: "not_evaluated" }));
      return;
    }
    for (const mode of ["path", "symbol", "source"] as const) {
      for (const [kind, query] of [["broad", "needle"], ["selective", mode === "symbol" ? "needle-0079" : "needle-1000"], ["none", "unmatched"]]) {
        const url = makeUrl(mode, query);
        let cursor = await measure(url, `${mode}/${kind}/first observation`);
        for (let repeat = 0; repeat < SCENARIO_REPEATS; repeat++) {
          const warmCursor = await measure(url, `${mode}/${kind}/warm`);
          cursor ||= warmCursor;
        }
        const expectsContinuation = kind === "broad" || (mode === "symbol" && kind === "selective");
        if (expectsContinuation && !cursor) failures.push(`${mode}/${kind}: missing expected continuation`);
        if (expectsContinuation && cursor) {
          const next = new URL(url); next.searchParams.set("cursor", cursor);
          for (let repeat = 0; repeat < SCENARIO_REPEATS; repeat++) await measure(next, `${mode}/${kind}/continuation`);
        }
      }
      const input = parseSearch(repositoryId, makeUrl(mode, "needle"))!;
      await capturePlan(guard, directory, mode + "-scope",
        mode === "source" ? sourceScopeSql : scopeSql(mode === "symbol"),
        mode === "symbol" ? [repositoryId, snapshotId, runId] : [repositoryId, snapshotId], { analyze: true, timeoutMs: 750 });
      await capturePlan(guard, directory, mode + "-page", pageSql(mode),
        [repositoryId, snapshotId, input.analysisRunId, input.q, null, null, null, 21], { analyze: true, timeoutMs: 750 });
    }
    const progress: Array<{ elapsedMs: number; processed: number }> = [];
    for (let batch = 0; batch < 20; batch++) {
      const start = performance.now();
      const writer = persistIndexingFileBatch(writerJob, Array.from({ length: 10 }, (_, i) => ({
        path: `synthetic/${batch}-${i}.ts`, extension: ".ts", fileType: "source" as const, language: "TypeScript",
        sizeBytes: 6, isEntryPoint: false, content: "needle", contentSha256: createHash("sha256").update("needle").digest("hex"),
      })), 10, { pool });
      const mode = (["source", "path", "symbol"] as const)[batch % 3];
      const [, , written] = await Promise.all([
        measure(makeUrl(mode, "needle"), `${mode}/two readers + indexing/broad`),
        measure(makeUrl(mode, "unmatched"), `${mode}/two readers + indexing/none`),
        writer,
      ]);
      if (written.kind !== "updated") {
        failures.push("Synthetic indexing batch did not advance.");
        break;
      }
      progress.push({ elapsedMs: performance.now() - start, processed: written.filesProcessed });
    }
    if (progress.at(-1)?.processed !== 200 || (await completeIndexingJob(writerJob, { pool })).kind !== "updated") {
      failures.push("Synthetic indexing did not finish.");
    }
    await Promise.all(pendingMeasurements);
    const scenarios = [...new Set(measurements.map(item => item.label))].map(label => {
      const samples = measurements.filter(item => item.label === label);
      const p95 = (key: "ms" | "checkoutMs" | "sqlMs") => samples.map(sample => sample[key]).sort((a,b) => a-b)[Math.ceil(samples.length * .95)-1];
      return { label, samples: samples.length, p95Ms: p95("ms"), p95SqlMs: p95("sqlMs"),
        p95CheckoutMs: p95("checkoutMs"), unavailable: samples.filter(sample => sample.status === 503).length,
        statementTimeouts: samples.filter(sample => sample.statementTimeout).length,
        incompleteSettlements: samples.filter(sample => !sample.settlementComplete).length,
        nearDeadline503: samples.filter(sample => sample.status === 503 && sample.ms >= 1950).length,
        otherFailures: samples.filter(sample => sample.status !== 200 && sample.status !== 503).length };
    });
    for (const scenario of scenarios) {
      if (scenario.p95Ms >= P95_TARGET_MS) failures.push(`${scenario.label}: p95 at or above ${P95_TARGET_MS} ms`);
      if (scenario.unavailable || scenario.otherFailures) failures.push(`${scenario.label}: unexpected request failures`);
      if (scenario.statementTimeouts) failures.push(`${scenario.label}: statement cancellations`);
      if (scenario.incompleteSettlements) failures.push(`${scenario.label}: incomplete diagnostic settlement`);
      console.log(JSON.stringify(scenario));
    }
    const summary = { measurementCollection: "complete", performanceAcceptance: failures.length ? "failed" : "passed",
      failures, progress, fixture };
    await writeFile(join(directory, "summary.json"), JSON.stringify({ ...summary, scenarios, measurements }, null, 2));
    console.log(JSON.stringify(summary));
  } finally {
    try { if (ownsFixture) await pool.query("DELETE FROM repositories WHERE id=$1", [repositoryId]); }
    finally { guard?.release(true); await pool.end(); }
  }
  if (failures.length) throw new Error("Search benchmark acceptance failed. See the reported metrics and summary.json.");
});
