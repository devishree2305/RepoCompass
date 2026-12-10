import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { assertDedicatedIntegrationDatabaseUrl } from "../../../src/lib/db/integration-test-database";
import {
  completeAnalysisRun,
  createAnalysisRun,
  failAnalysisRun,
  getPublishedAnalysisRun,
  persistAnalysisBatch,
  startAnalysisRun,
} from "../../../src/lib/analysis/persistence";
import type { AnalysisReferenceInput } from "../../../src/lib/analysis/persistence";
import type { ParseSummary } from "../../../src/lib/analysis/types";

const connectionString = assertDedicatedIntegrationDatabaseUrl(process.env.REPOCOMPASS_TEST_DATABASE_URL);
let pool: Pool | undefined;
const repositoryIds: string[] = [];

beforeAll(async () => {
  pool = new Pool({ connectionString, max: 3, connectionTimeoutMillis: 3_000 });
  const identity = await pool.query<{ database: string }>("SELECT current_database() AS database");
  if (identity.rows[0]?.database !== "repocompass_test") throw new Error("Analysis integration tests require repocompass_test.");
  const schema = await pool.query<{ present: boolean }>(
    `SELECT to_regclass('public.analysis_runs') IS NOT NULL
      AND to_regclass('public.analysis_file_results') IS NOT NULL
      AND to_regclass('public.analysis_symbols') IS NOT NULL
      AND to_regclass('public.analysis_references') IS NOT NULL AS present`,
  );
  if (!schema.rows[0]?.present) throw new Error("Apply migration 0002 to repocompass_test before analysis integration tests.");
});

afterEach(async () => {
  if (pool && repositoryIds.length) await pool.query("DELETE FROM repositories WHERE id = ANY($1::uuid[])", [repositoryIds.splice(0)]);
});
afterAll(async () => { await pool?.end(); pool = undefined; });

function db(): Pool { if (!pool) throw new Error("Integration database setup did not complete."); return pool; }

async function fixtureSnapshot(filePaths: string[]): Promise<{ repositoryId: string; snapshotId: string; fileIds: Map<string, string> }> {
  const repositoryId = randomUUID();
  const suffix = repositoryId.replaceAll("-", "").slice(0, 12);
  const owner = `analysis-${suffix}`; const name = `fixture-${suffix}`;
  await db().query("INSERT INTO repositories (id, github_repo_id, owner, name, canonical_full_name) VALUES ($1,$2,$3,$4,$5)", [repositoryId, `${Date.now()}${Math.floor(Math.random() * 1000)}`, owner, name, `${owner}/${name}`]);
  repositoryIds.push(repositoryId);
  const snapshotId = randomUUID();
  await db().query(
    `INSERT INTO indexing_jobs (id, repository_id, status, requested_ref, commit_sha, files_total, files_processed, started_at, finished_at)
     VALUES ($1,$2,'succeeded','main',$3,$4,$4,now(),now())`, [snapshotId, repositoryId, "b".repeat(40), filePaths.length],
  );
  const fileIds = new Map<string, string>();
  for (const path of filePaths) {
    const fileId = randomUUID(); fileIds.set(path, fileId);
    const extension = path.split(".").pop();
    await db().query(
      `INSERT INTO repository_files (id,indexing_job_id,path,extension,file_type,language,size_bytes)
       VALUES ($1,$2,$3,$4,'source','TypeScript',0)`, [fileId, snapshotId, path, extension ? `.${extension}` : null],
    );
  }
  return { repositoryId, snapshotId, fileIds };
}

const range = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 12, line: 1, column: 13 } };
function summary(withImport = false, withDiagnostic = true): ParseSummary {
  const reference = { kind: "import" as const, specifier: "./target", specifierTruncated: false, typeOnly: false, bindings: [{ kind: "named" as const, imported: "value", local: "value" }], range };
  return {
    language: "typescript", scriptKind: "ts", symbols: [{ name: "value", kind: "variable", export: { declarationModifier: false, default: false, exportedNames: [] }, range }],
    moduleReferences: withImport ? [reference] : [], diagnostics: withDiagnostic ? [{ code: 1005, start: 4, length: 1 }] : [], astNodesVisited: 9,
    traversalTruncated: false, symbolsTruncated: false, moduleReferencesTruncated: false, bindingsTruncated: false,
    boundedValuesTruncated: false, diagnosticsTruncated: false, resultTruncated: false,
  };
}
function internalRef(parse: ParseSummary, targetFileId: string): AnalysisReferenceInput {
  const reference = parse.moduleReferences[0];
  return { reference, resolution: { kind: reference.kind, specifier: reference.specifier, specifierTruncated: false, status: "internal", targetPath: "src/target.ts", range }, targetFileId };
}

describe("analysis persistence PostgreSQL integration", () => {
  it("persists an idempotent run, exact parser evidence, and publishes complete coverage", async () => {
    const fixture = await fixtureSnapshot(["src/main.ts", "src/target.ts"]);
    const input = { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 1 };
    const created = await createAnalysisRun(input, { pool: db() });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") return;
    expect(created.value.created).toBe(true);
    const duplicate = await createAnalysisRun(input, { pool: db() });
    expect(duplicate.kind).toBe("ok");
    if (duplicate.kind !== "ok") return;
    expect(duplicate.value.created).toBe(false);
    expect(duplicate.value.run.id).toBe(created.value.run.id);

    expect((await startAnalysisRun(created.value.run.id, { pool: db() })).kind).toBe("ok");
    const parsed = summary(true);
    const batch = await persistAnalysisBatch(created.value.run.id, [{ fileId: fixture.fileIds.get("src/main.ts")!, outcome: "partial", analysis: parsed, references: [internalRef(parsed, fixture.fileIds.get("src/target.ts")!)] }], { pool: db() });
    expect(batch).toMatchObject({ kind: "ok", value: { filesProcessed: 1, filesAnalyzed: 1, symbolsInserted: 1, referencesInserted: 1 } });
    const completed = await completeAnalysisRun(created.value.run.id, { complete: false, totalFiles: 1, analyzedFiles: 1, skippedFileCount: 0, skippedFiles: [], skippedPathSamplesTruncated: false, processedReferenceCount: 1, skippedReferenceCount: 0, incompleteReasons: ["parser_diagnostics"] }, { pool: db() });
    expect(completed).toMatchObject({ kind: "ok", value: { status: "partial", coverageComplete: false, coverageReasons: ["parser_diagnostics"] } });
    expect(await getPublishedAnalysisRun(fixture.snapshotId, "m6.2", "5.9.3", { pool: db() })).toMatchObject({ kind: "ok", value: { id: created.value.run.id, status: "partial" } });
    const rows = await db().query<{ offsets: number[] }>("SELECT ARRAY[start_offset,end_offset,start_line,start_column,end_line,end_column] AS offsets FROM analysis_symbols WHERE run_id = $1", [created.value.run.id]);
    expect(rows.rows[0].offsets).toEqual([0, 12, 1, 1, 1, 13]);
    const ref = await db().query<{ target_file_id: string; status: string }>("SELECT target_file_id, resolution_status AS status FROM analysis_references WHERE run_id = $1", [created.value.run.id]);
    expect(ref.rows[0]).toEqual({ target_file_id: fixture.fileIds.get("src/target.ts"), status: "internal" });

    const nextVersion = await createAnalysisRun({ ...input, pipelineVersion: "m6.3-next" }, { pool: db() });
    if (nextVersion.kind !== "ok") throw new Error("Expected another versioned analysis run.");
    await startAnalysisRun(nextVersion.value.run.id, { pool: db() });
    await persistAnalysisBatch(nextVersion.value.run.id, [{ fileId: fixture.fileIds.get("src/main.ts")!, outcome: "parsed", analysis: summary(false, false), references: [] }], { pool: db() });
    const completeCoverage = { complete: true, totalFiles: 1, analyzedFiles: 1, skippedFileCount: 0, skippedFiles: [], skippedPathSamplesTruncated: false, processedReferenceCount: 0, skippedReferenceCount: 0, incompleteReasons: [] };
    expect((await completeAnalysisRun(nextVersion.value.run.id, completeCoverage, { pool: db() })).kind).toBe("ok");
    expect(await getPublishedAnalysisRun(fixture.snapshotId, "m6.2", "5.9.3", { pool: db() })).toMatchObject({ kind: "ok", value: { id: created.value.run.id, status: "partial" } });
  });

  it("rejects internal targets outside the run snapshot and enforces the composite target foreign key", async () => {
    const source = await fixtureSnapshot(["src/main.ts"]);
    const foreign = await fixtureSnapshot(["src/target.ts"]);
    const created = await createAnalysisRun({ repositoryId: source.repositoryId, snapshotId: source.snapshotId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 1 }, { pool: db() });
    if (created.kind !== "ok") throw new Error("Expected test run creation.");
    await startAnalysisRun(created.value.run.id, { pool: db() });
    const parsed = summary(true);
    const result = await persistAnalysisBatch(created.value.run.id, [{ fileId: source.fileIds.get("src/main.ts")!, outcome: "partial", analysis: parsed, references: [internalRef(parsed, foreign.fileIds.get("src/target.ts")!)] }], { pool: db() });
    expect(result).toEqual({ kind: "snapshot_target_conflict" });
    const rows = await db().query("SELECT id FROM analysis_file_results WHERE run_id = $1", [created.value.run.id]);
    expect(rows.rowCount).toBe(0);

    const resultId = randomUUID();
    await db().query(
      `INSERT INTO analysis_file_results (id,run_id,snapshot_id,file_id,outcome,parser_language,parser_script_kind)
       VALUES ($1,$2,$3,$4,'parsed','typescript','ts')`,
      [resultId, created.value.run.id, source.snapshotId, source.fileIds.get("src/main.ts")],
    );
    await expect(db().query(
      `INSERT INTO analysis_references (id,run_id,snapshot_id,source_file_id,source_file_result_id,target_file_id,ordinal,
        kind,specifier,specifier_truncated,resolution_status,type_only,bindings,start_offset,end_offset,start_line,start_column,end_line,end_column)
       VALUES ($1,$2,$3,$4,$5,$6,0,'import','./target',false,'internal',false,'[]'::jsonb,0,12,1,1,1,13)`,
      [randomUUID(), created.value.run.id, source.snapshotId, source.fileIds.get("src/main.ts"), resultId, foreign.fileIds.get("src/target.ts")],
    )).rejects.toMatchObject({ code: "23503", constraint: "analysis_references_target_snapshot_fkey" });
  });

  it("persists explicit unsupported-file outcomes and publishes accounted-for incomplete coverage", async () => {
    const fixture = await fixtureSnapshot(["src/legacy.ts"]);
    const created = await createAnalysisRun({ repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, pipelineVersion: "m6.2", parserVersion: "unsupported-case", filesTotal: 1 }, { pool: db() });
    if (created.kind !== "ok") throw new Error("Expected unsupported-file analysis run.");
    await startAnalysisRun(created.value.run.id, { pool: db() });
    expect(await persistAnalysisBatch(created.value.run.id, [{ fileId: fixture.fileIds.get("src/legacy.ts")!, outcome: "unsupported", reason: "unsupported_language" }], { pool: db() })).toMatchObject({ kind: "ok", value: { filesProcessed: 1, filesAnalyzed: 0, filesSkipped: 1 } });
    const coverage = { complete: false, totalFiles: 1, analyzedFiles: 0, skippedFileCount: 1, skippedFiles: [{ path: "src/legacy.ts", reason: "unsupported_language" }], skippedPathSamplesTruncated: false, processedReferenceCount: 0, skippedReferenceCount: 0, incompleteReasons: ["unsupported_language"] };
    expect(await completeAnalysisRun(created.value.run.id, coverage, { pool: db() })).toMatchObject({ kind: "ok", value: { status: "partial", filesSkipped: 1 } });
  });

  it("does not permit analysis of an active indexing job or publish a failed run", async () => {
    const repositoryId = randomUUID(); const suffix = repositoryId.replaceAll("-", "").slice(0, 12);
    const owner = `analysis-${suffix}`; const name = `active-${suffix}`;
    await db().query("INSERT INTO repositories (id, github_repo_id, owner, name, canonical_full_name) VALUES ($1,$2,$3,$4,$5)", [repositoryId, `${Date.now()}${Math.floor(Math.random() * 1000)}`, owner, name, `${owner}/${name}`]);
    repositoryIds.push(repositoryId);
    const activeId = randomUUID();
    await db().query("INSERT INTO indexing_jobs (id,repository_id,status) VALUES ($1,$2,'running')", [activeId, repositoryId]);
    expect(await createAnalysisRun({ repositoryId, snapshotId: activeId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 0 }, { pool: db() })).toEqual({ kind: "snapshot_unavailable" });

    const completedSnapshot = await fixtureSnapshot(["src/main.ts"]);
    const failedRun = await createAnalysisRun({ repositoryId: completedSnapshot.repositoryId, snapshotId: completedSnapshot.snapshotId, pipelineVersion: "m6.2", parserVersion: "failure-case", filesTotal: 1 }, { pool: db() });
    if (failedRun.kind !== "ok") throw new Error("Expected failure-case analysis run.");
    await startAnalysisRun(failedRun.value.run.id, { pool: db() });
    await persistAnalysisBatch(failedRun.value.run.id, [{ fileId: completedSnapshot.fileIds.get("src/main.ts")!, outcome: "parsed", analysis: summary(false, false), references: [] }], { pool: db() });
    expect(await failAnalysisRun(failedRun.value.run.id, "analysis_timeout", { pool: db() })).toEqual({ kind: "ok", value: null });
    const retained = await db().query("SELECT id FROM analysis_file_results WHERE run_id = $1", [failedRun.value.run.id]);
    expect(retained.rowCount).toBe(1);
    expect(await getPublishedAnalysisRun(completedSnapshot.snapshotId, "m6.2", "failure-case", { pool: db() })).toEqual({ kind: "ok", value: null });
  });
});
