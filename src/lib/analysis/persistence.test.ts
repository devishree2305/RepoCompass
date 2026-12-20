import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  claimNextQueuedAnalysisRun,
  completeAnalysisRun,
  createAnalysisRun,
  failAnalysisRun,
  getPublishedAnalysisRun,
  persistAnalysisBatch,
  reconcileSuccessfulSnapshots,
  recoverInterruptedAnalysisRuns,
  retryFailedAnalysisRun,
  startAnalysisRun,
  type AnalysisRun,
} from "./persistence";
import type { ParseSummary } from "./types";

const repoId = randomUUID();
const snapshotId = randomUUID();
const runId = randomUUID();
function makeRun(patch: Partial<AnalysisRun> = {}): AnalysisRun {
  return { id: runId, repositoryId: repoId, snapshotId, pipelineVersion: "m6.2", parserVersion: "5.9.3", status: "queued", attemptCount: 0, filesTotal: 1, filesProcessed: 0, filesAnalyzed: 0, filesSkipped: 0, symbolsTotal: 0, referencesTotal: 0, coverageComplete: false, coverageReasons: [], coverageReport: null, failureCode: null, ...patch };
}
function coverage(complete: boolean) { return { complete, totalFiles: 1, analyzedFiles: 1, skippedFileCount: 0, skippedFiles: [], skippedPathSamplesTruncated: false, processedReferenceCount: 0, skippedReferenceCount: 0, incompleteReasons: complete ? [] : ["parser_diagnostics"] }; }
const parse: ParseSummary = {
  language: "typescript", scriptKind: "ts", symbols: [{ name: "run", kind: "function", export: { declarationModifier: true, default: false, exportedNames: [] }, range: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 18, line: 1, column: 19 } } }],
  moduleReferences: [], diagnostics: [{ code: 1005, start: 4, length: 1 }], astNodesVisited: 7,
  traversalTruncated: false, symbolsTruncated: true, moduleReferencesTruncated: false, bindingsTruncated: false, boundedValuesTruncated: false, diagnosticsTruncated: false, resultTruncated: false,
};

function fakeDb(handler: (sql: string, values?: unknown[]) => unknown) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values });
    if (["BEGIN", "COMMIT"].includes(sql)) return { rows: [], rowCount: 0 } as never;
    return handler(sql, values) as never;
  });
  const client = { query, release: vi.fn() } as unknown as PoolClient;
  return { calls, query, client, pool: { connect: vi.fn(async () => client) } };
}

describe("analysis persistence", () => {
  it("creates an idempotent versioned run only for a succeeded snapshot", async () => {
    const run = makeRun();
    const db = fakeDb((sql) => {
      if (sql.includes("SELECT status FROM indexing_jobs")) return { rows: [{ status: "succeeded" }] };
      if (sql.includes("INSERT INTO analysis_runs")) return { rows: [run] };
      throw new Error("unexpected query");
    });
    const result = await createAnalysisRun({ repositoryId: repoId, snapshotId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 1 }, { pool: db.pool });
    expect(result).toEqual({ kind: "ok", value: { run, created: true } });
    expect(db.calls.find((call) => call.sql.includes("SELECT status FROM indexing_jobs"))?.values).toEqual([snapshotId, repoId]);
    expect(db.calls.find((call) => call.sql.includes("INSERT INTO analysis_runs"))?.sql).toContain("ON CONFLICT (snapshot_id, pipeline_version, parser_version) DO NOTHING");
    expect(db.query.mock.calls.map(([sql]) => sql)).toContain("COMMIT");
  });

  it("rejects non-successful snapshots without inserting a run", async () => {
    const db = fakeDb((sql) => sql.includes("SELECT status FROM indexing_jobs") ? { rows: [{ status: "failed" }] } : { rows: [] });
    const result = await createAnalysisRun({ repositoryId: repoId, snapshotId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 0 }, { pool: db.pool });
    expect(result).toEqual({ kind: "snapshot_unavailable" });
    expect(db.calls.some((call) => call.sql.includes("INSERT INTO analysis_runs"))).toBe(false);
  });

  it("returns an existing run for duplicate version identity and rejects a conflicting file total", async () => {
    const run = makeRun();
    let firstInsert = true;
    const db = fakeDb((sql) => {
      if (sql.includes("SELECT status FROM indexing_jobs")) return { rows: [{ status: "succeeded" }] };
      if (sql.includes("INSERT INTO analysis_runs")) { if (firstInsert) { firstInsert = false; return { rows: [run] }; } return { rows: [] }; }
      if (sql.includes("SELECT id, repository_id")) return { rows: [run] };
      throw new Error("unexpected query");
    });
    const input = { repositoryId: repoId, snapshotId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 1 };
    expect(await createAnalysisRun(input, { pool: db.pool })).toMatchObject({ kind: "ok", value: { created: true } });
    expect(await createAnalysisRun(input, { pool: db.pool })).toMatchObject({ kind: "ok", value: { created: false, run: { id: runId } } });
    expect(await createAnalysisRun({ ...input, filesTotal: 2 }, { pool: db.pool })).toEqual({ kind: "identity_conflict" });
  });

  it("starts only queued runs and increments the bounded attempt counter", async () => {
    const started = makeRun({ status: "running", attemptCount: 1 });
    const db = fakeDb((sql) => sql.includes("UPDATE analysis_runs") ? { rows: [started] } : { rows: [] });
    expect(await startAnalysisRun(runId, { pool: db.pool })).toEqual({ kind: "ok", value: started });
    expect(db.calls.find((call) => call.sql.includes("attempt_count < $2"))?.values).toEqual([runId, 3]);
  });

  it("requires file outcomes to match parser diagnostics and truncation state", async () => {
    const pool = { connect: vi.fn() };
    expect(await persistAnalysisBatch(runId, [{ fileId: randomUUID(), outcome: "parsed", analysis: parse, references: [] }], { pool: pool as never })).toEqual({ kind: "invalid_input" });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it("writes a partial result with exact ranges, diagnostics, and truncation flags in one transaction", async () => {
    const db = fakeDb((sql) => {
      if (sql.includes("SELECT status, snapshot_id")) return { rows: [{ status: "running", snapshotId, filesTotal: 1, filesProcessed: 0 }] };
      if (sql.includes("INSERT INTO analysis_file_results")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO analysis_symbols")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE analysis_runs SET files_processed")) return { rows: [], rowCount: 1 };
      throw new Error("unexpected query");
    });
    const result = await persistAnalysisBatch(runId, [{ fileId: randomUUID(), outcome: "partial", analysis: parse, references: [] }], { pool: db.pool });
    expect(result).toEqual({ kind: "ok", value: { filesProcessed: 1, filesAnalyzed: 1, filesSkipped: 0, symbolsInserted: 1, referencesInserted: 0 } });
    const resultInsert = db.calls.find((call) => call.sql.includes("INSERT INTO analysis_file_results"));
    expect(resultInsert?.values?.slice(11, 13)).toEqual([JSON.stringify(parse.diagnostics), parse.astNodesVisited]);
    expect(resultInsert?.values?.slice(13, 20)).toEqual([false, true, false, false, false, false, false]);
    const symbolInsert = db.calls.find((call) => call.sql.includes("INSERT INTO analysis_symbols"));
    expect(symbolInsert?.values).toContain(18);
    expect(db.query.mock.calls.at(-1)?.[0]).toBe("COMMIT");
  });

  it("rejects references that do not preserve parser output or attach internal targets to non-internal resolutions", async () => {
    const reference = { kind: "import" as const, specifier: "react", specifierTruncated: false, typeOnly: false, bindings: [], range: parse.moduleReferences[0]?.range ?? { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } } };
    const alteredParse = { ...parse, moduleReferences: [reference] };
    const base = { fileId: randomUUID(), outcome: "partial" as const, analysis: alteredParse };
    const pool = { connect: vi.fn() };
    expect(await persistAnalysisBatch(runId, [{ ...base, references: [{ reference, resolution: { kind: "import", specifier: "react", specifierTruncated: false, status: "internal", range: reference.range } as const }] }], { pool: pool as never })).toEqual({ kind: "invalid_input" });
    expect(await persistAnalysisBatch(runId, [{ ...base, references: [{ reference, resolution: { kind: "import", specifier: "react", specifierTruncated: false, status: "external", range: reference.range, externalKind: "bare_package" } as const, targetFileId: randomUUID() }] }], { pool: pool as never })).toEqual({ kind: "invalid_input" });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it("bounds each bulk table insert below PostgreSQL's parameter limit", async () => {
    const tooManySymbols = Array.from({ length: 3_001 }, (_, index) => ({ ...parse.symbols[0], name: `symbol${index}` }));
    const oversizedParse = { ...parse, symbols: tooManySymbols };
    const pool = { connect: vi.fn() };
    expect(await persistAnalysisBatch(runId, [{ fileId: randomUUID(), outcome: "partial", analysis: oversizedParse, references: [] }], { pool: pool as never })).toEqual({ kind: "invalid_input" });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it("rolls back the complete batch on an insertion error and discards clients when rollback fails", async () => {
    const db = fakeDb((sql) => {
      if (sql.includes("SELECT status, snapshot_id")) return { rows: [{ status: "running", snapshotId, filesTotal: 1, filesProcessed: 0 }] };
      if (sql.includes("INSERT INTO analysis_file_results")) throw new Error("private db message");
      if (sql === "ROLLBACK") throw new Error("rollback failure");
      return { rows: [], rowCount: 0 };
    });
    const result = await persistAnalysisBatch(runId, [{ fileId: randomUUID(), outcome: "partial", analysis: parse, references: [] }], { pool: db.pool });
    expect(result).toEqual({ kind: "database_failure" });
    expect(db.query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK");
    expect(db.client.release).toHaveBeenCalledWith(true);
  });

  it("publishes incomplete coverage as partial and preserves explicit reasons", async () => {
    const partial = makeRun({ status: "partial", filesProcessed: 1, filesAnalyzed: 1, coverageReasons: ["parser_diagnostics"], coverageReport: coverage(false) });
    const db = fakeDb((sql) => {
      if (sql.includes("SELECT status, files_total")) return { rows: [{ status: "running", filesTotal: 1, filesProcessed: 1, filesAnalyzed: 1, filesSkipped: 0, referencesTotal: 0 }] };
      if (sql.includes("UPDATE analysis_runs SET status")) return { rows: [partial] };
      return { rows: [] };
    });
    const report = coverage(false);
    const result = await completeAnalysisRun(runId, report, { pool: db.pool });
    expect(result).toEqual({ kind: "ok", value: partial });
    expect(db.calls.find((call) => call.sql.includes("UPDATE analysis_runs SET status"))?.values).toEqual([runId, "partial", false, '["parser_diagnostics"]', JSON.stringify(report)]);
  });

  it("refuses publication before all files are accounted for", async () => {
    const db = fakeDb((sql) => sql.includes("SELECT status, files_total") ? { rows: [{ status: "running", filesTotal: 2, filesProcessed: 1, filesAnalyzed: 1, filesSkipped: 0 }] } : { rows: [] });
    expect(await completeAnalysisRun(runId, coverage(true), { pool: db.pool })).toEqual({ kind: "progress_conflict" });
    expect(db.calls.some((call) => call.sql.includes("UPDATE analysis_runs SET status"))).toBe(false);
  });

  it("refuses publication when processed-reference coverage differs from persisted references", async () => {
    const db = fakeDb((sql) => sql.includes("SELECT status, files_total") ? { rows: [{ status: "running", filesTotal: 1, filesProcessed: 1, filesAnalyzed: 1, filesSkipped: 0, referencesTotal: 2 }] } : { rows: [] });
    expect(await completeAnalysisRun(runId, { ...coverage(true), processedReferenceCount: 1 }, { pool: db.pool })).toEqual({ kind: "progress_conflict" });
    expect(db.calls.some((call) => call.sql.includes("UPDATE analysis_runs SET status"))).toBe(false);
  });

  it("fails only a running run using an allowlisted code and keeps errors generic", async () => {
    const db = fakeDb((sql) => sql.includes("UPDATE analysis_runs SET status = 'failed'") ? { rows: [], rowCount: 1 } : { rows: [] });
    expect(await failAnalysisRun(runId, "secret database detail", { pool: db.pool })).toEqual({ kind: "ok", value: null });
    expect(db.calls.find((call) => call.sql.includes("UPDATE analysis_runs SET status = 'failed'"))?.values).toEqual([runId, "unknown_error"]);
  });

  it("returns only published runs and sanitizes read failures as unavailable", async () => {
    const published = makeRun({ status: "succeeded", filesProcessed: 1, filesAnalyzed: 1, coverageComplete: true });
    const pool = { query: vi.fn(async (sql: string) => sql.includes("SELECT") ? ({ rows: [published] }) : ({ rows: [] })) };
    expect(await getPublishedAnalysisRun(snapshotId, "m6.2", "5.9.3", { pool: pool as never })).toEqual({ kind: "ok", value: published });
    expect(pool.query.mock.calls[0][0]).toContain("status IN ('succeeded', 'partial')");
    expect(await getPublishedAnalysisRun(snapshotId, "m6.2", "5.9.3", { pool: { query: vi.fn(async () => { throw new Error("secret"); }) } as never })).toEqual({ kind: "database_failure" });
  });

  it("claims queued analysis work with SKIP LOCKED on the held session", async () => {
    const claimed = makeRun({ status: "running", attemptCount: 1 });
    const db = fakeDb((sql) => sql.includes("WITH next_run") ? { rows: [claimed] } : { rows: [] });
    const assertHeld = vi.fn(async () => true);
    expect(await claimNextQueuedAnalysisRun({ workerSession: { client: db.client, assertHeld } })).toEqual({ kind: "claimed", run: claimed });
    expect(db.calls.find((call) => call.sql.includes("WITH next_run"))?.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(assertHeld).toHaveBeenCalledTimes(3);
    expect(db.pool.connect).not.toHaveBeenCalled();
    expect(db.client.release).not.toHaveBeenCalled();
  });

  it("rolls back a claimed run if advisory-lock ownership is lost before commit", async () => {
    const db = fakeDb((sql) => sql.includes("WITH next_run") ? { rows: [makeRun({ status: "running", attemptCount: 1 })] } : { rows: [] });
    const assertHeld = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await claimNextQueuedAnalysisRun({ workerSession: { client: db.client, assertHeld } })).toEqual({ kind: "worker_lock_lost" });
    expect(db.query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK");
    expect(db.query.mock.calls.map(([sql]) => sql)).not.toContain("COMMIT");
  });

  it("discards a worker client when rollback fails", async () => {
    const db = fakeDb(() => { throw new Error("private database diagnostic"); });
    db.query.mockImplementation(async (sql: string, values?: unknown[]) => {
      db.calls.push({ sql, values });
      if (sql === "BEGIN") return { rows: [], rowCount: 0 } as never;
      if (sql === "ROLLBACK") throw new Error("rollback diagnostic");
      throw new Error("private database diagnostic");
    });
    expect(await claimNextQueuedAnalysisRun({ workerSession: { client: db.client, assertHeld: async () => true } })).toEqual({ kind: "database_failure" });
    expect(db.client.release).toHaveBeenCalledWith(true);
  });

  it("reconciles a bounded page of successful snapshots using versioned uniqueness", async () => {
    const db = fakeDb((sql) => {
      if (sql.includes("NOT EXISTS")) return { rows: [{ repositoryId: repoId, snapshotId, filesTotal: 2 }] };
      if (sql.includes("INSERT INTO analysis_runs")) return { rows: [], rowCount: 1 };
      throw new Error("unexpected query");
    });
    expect(await reconcileSuccessfulSnapshots({ pool: db.pool, limit: 2 })).toEqual({ kind: "reconciled", examined: 1, scheduled: 1 });
    expect(db.calls.find((call) => call.sql.includes("NOT EXISTS"))?.values?.[2]).toBe(2);
    expect(db.calls.find((call) => call.sql.includes("INSERT INTO analysis_runs"))?.sql).toContain("ON CONFLICT (snapshot_id, pipeline_version, parser_version) DO NOTHING");
  });

  it("reports a sanitized analysis recovery permission failure and rolls back", async () => {
    const db = fakeDb(sql => {
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw Object.assign(new Error("private database detail"), { code: "42501" });
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(recoverInterruptedAnalysisRuns({ client: db.client, assertHeld: async () => true }))
        .resolves.toEqual({ kind: "database_failure" });
      expect(log.mock.calls).toEqual([["RepoCompass worker failure: stage=analysis_recovery reason=permission_denied"]]);
      expect(db.calls.map(call => call.sql)).toContain("ROLLBACK");
      expect(db.client.release).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it("requeues interrupted attempts below the bound and terminally fails exhausted attempts", async () => {
    const db = fakeDb((sql) => {
      if (sql.includes("SELECT id, attempt_count")) return { rows: [{ id: runId, attemptCount: 1, status: "running" }, { id: randomUUID(), attemptCount: 3, status: "running" }] };
      if (sql.includes("DELETE FROM analysis_file_results")) return { rows: [], rowCount: 1 };
      if (sql.includes("SET status = 'queued'")) return { rows: [], rowCount: 1 };
      if (sql.includes("SET status = 'failed'")) return { rows: [], rowCount: 1 };
      throw new Error("unexpected query");
    });
    expect(await recoverInterruptedAnalysisRuns({ client: db.client, assertHeld: async () => true })).toEqual({ kind: "recovered", requeued: 1, failed: 1 });
    expect(db.calls.find((call) => call.sql.includes("SELECT id, attempt_count"))?.sql).toContain("LIMIT $1");
    expect(db.calls.find((call) => call.sql.includes("SELECT id, attempt_count"))?.values).toEqual([100, null, ["analysis_timeout", "analysis_persistence_failed", "analysis_unavailable", "unknown_error"], 3]);
    expect(db.calls.filter((call) => call.sql.includes("DELETE FROM analysis_file_results"))).toHaveLength(1);
  });

  it("clears only retryable failed runs before requeueing", async () => {
    const db = fakeDb((sql) => {
      if (sql.includes("SELECT status, failure_code")) return { rows: [{ status: "failed", failureCode: "analysis_timeout", attemptCount: 1 }] };
      if (sql.includes("DELETE FROM analysis_file_results")) return { rows: [], rowCount: 1 };
      if (sql.includes("SET status = 'queued'")) return { rows: [], rowCount: 1 };
      throw new Error("unexpected query");
    });
    expect(await retryFailedAnalysisRun(runId, { pool: db.pool })).toEqual({ kind: "ok", value: null });
    expect(db.calls.find((call) => call.sql.includes("DELETE FROM analysis_file_results"))?.values).toEqual([runId]);
    expect(db.calls.find((call) => call.sql.includes("SET status = 'queued'"))?.sql).toContain("references_total = 0");
  });

  it("recovers a transient failure if shutdown occurs between failure and retry reset", async () => {
    const db = fakeDb((sql) => {
      if (sql.includes("SELECT id, attempt_count")) return { rows: [{ id: runId, attemptCount: 1, status: "failed" }] };
      if (sql.includes("DELETE FROM analysis_file_results")) return { rows: [], rowCount: 1 };
      if (sql.includes("SET status = 'queued'")) return { rows: [], rowCount: 1 };
      throw new Error("unexpected query");
    });
    expect(await recoverInterruptedAnalysisRuns({ client: db.client, assertHeld: async () => true }, { runId })).toEqual({ kind: "recovered", requeued: 1, failed: 0 });
    expect(db.calls.find((call) => call.sql.includes("SELECT id, attempt_count"))?.sql).toContain("failure_code = ANY($3::text[])");
    expect(db.calls.find((call) => call.sql.includes("DELETE FROM analysis_file_results"))?.values).toEqual([runId]);
  });

  it("does not retry deterministic or unknown non-allowlisted analysis failures", async () => {
    const db = fakeDb((sql) => sql.includes("SELECT status, failure_code")
      ? { rows: [{ status: "failed", failureCode: "unsupported_language", attemptCount: 1 }] }
      : { rows: [] });
    expect(await retryFailedAnalysisRun(runId, { pool: db.pool })).toEqual({ kind: "invalid_transition" });
    expect(db.calls.some((call) => call.sql.includes("DELETE FROM analysis_file_results"))).toBe(false);
  });
});
