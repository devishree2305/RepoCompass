import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import { assertDedicatedIntegrationDatabaseUrl } from "../../../src/lib/db/integration-test-database";
import { LOGIC_SCHEMA_VERSION, type LogicFileIdentity, type LogicFunctionResult, type LogicRange } from "../../../src/lib/logic/contracts";
import { extractTypeScriptLogic, TYPESCRIPT_LOGIC_EXTRACTOR_VERSION } from "../../../src/lib/logic/typescript-extractor";
import { extractJavaLogic, JAVA_LOGIC_EXTRACTOR_VERSION } from "../../../src/lib/logic/java-extractor";
import { extractSpringEvidence, JAVA_SPRING_EXTRACTOR_VERSION } from "../../../src/lib/logic/java-spring";

const connectionString = assertDedicatedIntegrationDatabaseUrl(process.env.REPOCOMPASS_TEST_DATABASE_URL);
let pool: Pool | undefined;
let client: PoolClient | undefined;

beforeAll(async () => {
  pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 3_000 });
  const identity = await pool.query<{ database: string; restricted: boolean }>(
    `SELECT current_database() AS database,
       NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS restricted
     FROM pg_roles WHERE rolname = current_user`,
  );
  if (identity.rows[0]?.database !== "repocompass_test" || !identity.rows[0]?.restricted) {
    throw new Error("Logic schema integration requires the dedicated restricted repocompass_test role.");
  }
  const required = ["repositories", "indexing_jobs", "repository_files", "analysis_runs", "analysis_file_results",
    "analysis_symbols", "analysis_references", "admission_events", "logic_runs", "logic_file_results", "logic_functions", "logic_published_runs"];
  const schema = await pool.query<{ present: boolean }>(
    "SELECT bool_and(to_regclass('public.' || name) IS NOT NULL) AS present FROM unnest($1::text[]) AS names(name)", [required],
  );
  if (!schema.rows[0]?.present) throw new Error("Apply migrations 0001–0004 to the isolated test database before running logic schema tests.");
});

beforeEach(async () => {
  client = await pool!.connect();
  await client.query("BEGIN");
});
afterEach(async () => {
  const connection = client;
  client = undefined;
  if (!connection) return;
  try { await connection.query("ROLLBACK"); connection.release(); }
  catch { connection.release(true); throw new Error("Logic test transaction cleanup failed."); }
});
afterAll(async () => { await pool?.end(); pool = undefined; });

function db(): PoolClient {
  if (!client) throw new Error("Logic schema test transaction not initialized.");
  return client;
}

type Snapshot = { repositoryId: string; snapshotId: string; fileId: string; source: string; path: string; hash: string; language: "typescript" | "java" };
type Run = { id: string; snapshot: Snapshot; pipeline: string };

async function snapshot(source = "function f(){return 1;}", language: Snapshot["language"] = "typescript",
  status: "succeeded" | "failed" = "succeeded", existingRepositoryId?: string): Promise<Snapshot> {
  const repositoryId = existingRepositoryId ?? randomUUID();
  if (!existingRepositoryId) {
    const suffix = repositoryId.replaceAll("-", "").slice(0, 12);
    const githubId = (Number.parseInt(suffix, 16) + 1_000_000_000_000_000).toString();
    await db().query(`INSERT INTO repositories (id,github_repo_id,owner,name,canonical_full_name)
      VALUES ($1,$2,'logic-fixture',$3,$4)`, [repositoryId, githubId, suffix, `logic-fixture/${suffix}`]);
  }
  const snapshotId = randomUUID();
  const fileId = randomUUID();
  const path = language === "java" ? "src/A.java" : "src/a.ts";
  const hash = createHash("sha256").update(source).digest("hex");
  await db().query(`INSERT INTO indexing_jobs (id,repository_id,status,commit_sha,files_total,files_processed,started_at,finished_at)
    VALUES ($1,$2,$3,$4,1,1,now(),now())`, [snapshotId, repositoryId, status, "a".repeat(40)]);
  await db().query(`INSERT INTO repository_files (id,indexing_job_id,path,extension,file_type,language,size_bytes,content,content_sha256)
    VALUES ($1,$2,$3,$4,'source',$5,$6,$7,$8)`, [fileId, snapshotId, path, language === "java" ? ".java" : ".ts",
    language === "java" ? "Java" : "TypeScript", Buffer.byteLength(source), source, hash]);
  return { repositoryId, snapshotId, fileId, source, path, hash, language };
}

async function createRun(snap: Snapshot, pipeline = "fixture-1", spring = false): Promise<Run> {
  const id = randomUUID();
  await db().query(`INSERT INTO logic_runs (id,repository_id,snapshot_id,schema_version,pipeline_version,
    typescript_extractor_version,java_cfg_extractor_version,spring_extractor_version,eligible_files_total,files_total)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,1)`, [id, snap.repositoryId, snap.snapshotId, LOGIC_SCHEMA_VERSION, pipeline,
    TYPESCRIPT_LOGIC_EXTRACTOR_VERSION, snap.language === "java" ? JAVA_LOGIC_EXTRACTOR_VERSION : null,
    spring ? JAVA_SPRING_EXTRACTOR_VERSION : null]);
  return { id, snapshot: snap, pipeline };
}

async function start(run: Run) {
  await db().query("UPDATE logic_runs SET status='running',attempt_count=1,started_at=now() WHERE id=$1", [run.id]);
}

function identity(run: Run, extractorVersion: string): LogicFileIdentity {
  const snap = run.snapshot;
  return { repositoryId: snap.repositoryId, snapshotId: snap.snapshotId, logicRunId: run.id, fileId: snap.fileId,
    relativePath: snap.path, contentSha256: snap.hash, language: snap.language, schemaVersion: LOGIC_SCHEMA_VERSION, extractorVersion };
}

interface FileInput {
  runId: string;
  snapshotId: string;
  fileId: string;
  hash: string | null;
  language: Snapshot["language"];
  ordinal?: number;
  coverage: "complete" | "partial" | "unsupported";
  reasons: string[];
  functions: number;
  sourceBytes?: number;
  astNodes?: number;
  elapsedMs?: number;
  springCoverage?: "complete" | "partial" | "unsupported";
  springReasons?: string[];
  springEvidence?: unknown;
}

const fileInput = (run: Run): FileInput => ({ runId: run.id, snapshotId: run.snapshot.snapshotId, fileId: run.snapshot.fileId,
  hash: run.snapshot.hash, language: run.snapshot.language, coverage: "complete", reasons: [], functions: 0 });

async function insertFile(input: FileInput) {
  const id = randomUUID();
  await db().query(`INSERT INTO logic_file_results (id,run_id,snapshot_id,file_id,ordinal,language,content_sha256,
    coverage,reasons,function_count,source_bytes,ast_nodes_visited,elapsed_ms,spring_coverage,spring_reasons,spring_evidence)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)`, [id, input.runId, input.snapshotId,
    input.fileId, input.ordinal ?? 0, input.language, input.hash, input.coverage, input.reasons, input.functions,
    input.sourceBytes ?? 0, input.astNodes ?? 0, input.elapsedMs ?? 0, input.springCoverage ?? null, input.springReasons ?? [],
    input.springEvidence === undefined ? null : JSON.stringify(input.springEvidence)]);
  return id;
}

const rangeValues = (range: LogicRange | null) => range ? [range.start.offset, range.end.offset, range.start.line,
  range.start.column, range.end.line, range.end.column] : [null, null, null, null, null, null];

async function insertFunction(resultId: string, fn: LogicFunctionResult, ordinal = 0) {
  await db().query(`INSERT INTO logic_functions (id,file_result_id,run_id,snapshot_id,file_id,ordinal,function_key,name,coverage,reasons,
    declaration_start_offset,declaration_end_offset,declaration_start_line,declaration_start_column,declaration_end_line,declaration_end_column,
    body_start_offset,body_end_offset,body_start_line,body_start_column,body_end_line,body_end_column,graph)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::jsonb)`,
  [randomUUID(), resultId, fn.file.logicRunId, fn.file.snapshotId, fn.file.fileId, ordinal, fn.definition.id, fn.definition.name,
    fn.coverage, fn.reasons, ...rangeValues(fn.definition.declaration), ...rangeValues(fn.definition.body), fn.graph === null ? null : JSON.stringify(fn.graph)]);
}

async function publish(run: Run, input: FileInput, resultBytes: number, reasons = input.reasons) {
  await db().query(`UPDATE logic_runs SET status=$2,finished_at=now(),files_processed=1,functions_total=$3,source_bytes=$4,
    ast_nodes_visited=$5,result_bytes=$6,elapsed_ms=$7,coverage_reasons=$8 WHERE id=$1`, [run.id,
    reasons.length ? "partial" : "succeeded", input.functions, input.sourceBytes ?? 0, input.astNodes ?? 0, resultBytes, input.elapsedMs ?? 0, reasons]);
}

async function published(run: Run) {
  return (await db().query("SELECT id FROM logic_published_runs WHERE repository_id=$1 AND snapshot_id=$2 AND id=$3",
    [run.snapshot.repositoryId, run.snapshot.snapshotId, run.id])).rowCount === 1;
}

/** Recover a rejected statement without poisoning the outer fixture transaction. */
async function rejectsConstraint(action: () => Promise<unknown>, code: string, constraint: string) {
  await db().query("SAVEPOINT logic_constraint");
  try { await expect(action()).rejects.toMatchObject({ code, constraint }); }
  finally {
    await db().query("ROLLBACK TO SAVEPOINT logic_constraint");
    await db().query("RELEASE SAVEPOINT logic_constraint");
  }
}

async function completeTypeScript(run: Run) {
  const result = extractTypeScriptLogic(identity(run, TYPESCRIPT_LOGIC_EXTRACTOR_VERSION), run.snapshot.source);
  expect(result.coverage).toBe("complete");
  const input: FileInput = { ...fileInput(run), functions: result.functions.length, sourceBytes: result.usage.sourceBytes,
    astNodes: result.usage.astNodesVisited, elapsedMs: result.usage.elapsedMs };
  const resultId = await insertFile(input);
  for (const [ordinal, fn] of result.functions.entries()) await insertFunction(resultId, fn, ordinal);
  await publish(run, input, Buffer.byteLength(JSON.stringify(result.functions), "utf8"));
  return { resultId, result, input };
}

describe("0004 logic persistence schema (isolated PostgreSQL)", () => {
  it("publishes a complete graph without changing existing snapshot, source or V1 analysis rows", async () => {
    const snap = await snapshot();
    const analysisId = randomUUID();
    await db().query(`INSERT INTO analysis_runs (id,repository_id,snapshot_id,pipeline_version,parser_version,files_total)
      VALUES ($1,$2,$3,'legacy-pipeline','legacy-parser',1)`, [analysisId, snap.repositoryId, snap.snapshotId]);
    const oldRows = () => db().query(`SELECT j.status,f.content,f.content_sha256,a.status AS analysis_status,a.pipeline_version
      FROM indexing_jobs j JOIN repository_files f ON f.indexing_job_id=j.id
      JOIN analysis_runs a ON a.snapshot_id=j.id WHERE j.id=$1 AND f.id=$2 AND a.id=$3`, [snap.snapshotId, snap.fileId, analysisId]);
    const before = (await oldRows()).rows;
    const run = await createRun(snap);
    expect(await published(run)).toBe(false);
    await start(run);
    expect(await published(run)).toBe(false);
    const { result } = await completeTypeScript(run);
    expect(await published(run)).toBe(true);
    const stored = await db().query("SELECT function_key,graph FROM logic_functions WHERE run_id=$1", [run.id]);
    expect(stored.rows).toEqual([{ function_key: result.functions[0].definition.id, graph: result.functions[0].graph }]);
    expect((await oldRows()).rows).toEqual(before);
  });

  it("enforces version idempotency with disabled extractors, one running run and lifecycle timestamps", async () => {
    const snap = await snapshot();
    const run = await createRun(snap);
    await rejectsConstraint(() => createRun(snap), "23505", "logic_runs_version_key");
    const next = await createRun(snap, "fixture-2");
    await rejectsConstraint(() => db().query("UPDATE logic_runs SET status='running' WHERE id=$1", [run.id]), "23514", "logic_runs_lifecycle_check");
    await start(run);
    await rejectsConstraint(() => start(next), "23505", "logic_runs_one_running_idx");
    await rejectsConstraint(() => db().query("UPDATE logic_runs SET status='succeeded',finished_at=now() WHERE id=$1", [run.id]),
      "23514", "logic_runs_lifecycle_check");
    await rejectsConstraint(() => db().query("UPDATE logic_runs SET source_bytes=5242881 WHERE id=$1", [run.id]),
      "23514", "logic_runs_budget_check");
  });

  it("rejects cross-repository snapshots and cross-snapshot run/file associations", async () => {
    const first = await snapshot();
    const second = await snapshot("function g(){}", "typescript", "succeeded", first.repositoryId);
    const foreign = await snapshot();
    await rejectsConstraint(() => createRun({ ...first, repositoryId: foreign.repositoryId }), "23503", "logic_runs_snapshot_repository_fkey");
    const run = await createRun(first);
    await start(run);
    await rejectsConstraint(() => insertFile({ ...fileInput(run), fileId: second.fileId }), "23503", "logic_file_results_file_snapshot_fkey");
    await rejectsConstraint(() => insertFile({ ...fileInput(run), snapshotId: second.snapshotId, fileId: second.fileId }),
      "23503", "logic_file_results_run_snapshot_fkey");
    await insertFile(fileInput(run));
    await rejectsConstraint(() => insertFile({ ...fileInput(run), ordinal: 1 }), "23505", "logic_file_results_run_file_key");
  });

  it("rejects cross-run function references and duplicate deterministic keys", async () => {
    const snap = await snapshot();
    const first = await createRun(snap);
    await start(first);
    const { resultId, result } = await completeTypeScript(first);
    const next = await createRun(snap, "fixture-2");
    await start(next);
    const fn = result.functions[0];
    await rejectsConstraint(() => insertFunction(resultId, { ...fn, file: { ...fn.file, logicRunId: next.id } }),
      "23503", "logic_functions_file_result_scope_fkey");
    await rejectsConstraint(() => insertFunction(resultId, fn, 1), "23505", "logic_functions_run_key");
  });

  it("accepts an explicit partial CFG and a graphless Java interface declaration with separate Spring evidence", async () => {
    const ts = await snapshot("function f(){try { return 1; } finally { cleanup(); }}");
    const first = await createRun(ts);
    await start(first);
    const partial = extractTypeScriptLogic(identity(first, TYPESCRIPT_LOGIC_EXTRACTOR_VERSION), ts.source);
    expect(partial.coverage).toBe("partial");
    const input: FileInput = { ...fileInput(first), coverage: partial.coverage, reasons: partial.reasons, functions: partial.functions.length,
      sourceBytes: partial.usage.sourceBytes, astNodes: partial.usage.astNodesVisited, elapsedMs: partial.usage.elapsedMs };
    const resultId = await insertFile(input);
    await insertFunction(resultId, partial.functions[0]);
    await publish(first, input, Buffer.byteLength(JSON.stringify(partial.functions)));
    expect(await published(first)).toBe(true);

    const javaSource = "import org.springframework.data.jpa.repository.JpaRepository; interface A extends JpaRepository<Item,Long> { Object findByName(String name); }";
    const java = await snapshot(javaSource, "java");
    const second = await createRun(java, "fixture-java", true);
    await start(second);
    const cfg = await extractJavaLogic(identity(second, JAVA_LOGIC_EXTRACTOR_VERSION), java.source);
    const spring = await extractSpringEvidence(identity(second, JAVA_SPRING_EXTRACTOR_VERSION), java.source);
    expect(cfg.coverage).toBe("unsupported");
    expect(cfg.functions[0].graph).toBeNull();
    expect(spring.coverage).toBe("complete");
    const evidence = { declarations: spring.declarations, evidence: spring.evidence, endpoints: spring.endpoints, diagnostics: spring.diagnostics };
    const javaInput: FileInput = { ...fileInput(second), coverage: cfg.coverage, reasons: cfg.reasons, functions: cfg.functions.length,
      sourceBytes: cfg.usage.sourceBytes, astNodes: cfg.usage.astNodesVisited + spring.usage.astNodesVisited,
      elapsedMs: cfg.usage.elapsedMs + spring.usage.elapsedMs, springCoverage: spring.coverage, springReasons: spring.reasons, springEvidence: evidence };
    const javaId = await insertFile(javaInput);
    await insertFunction(javaId, cfg.functions[0]);
    await publish(second, javaInput, Buffer.byteLength(JSON.stringify(cfg.functions)) + Buffer.byteLength(JSON.stringify(evidence)));
    expect(await published(second)).toBe(true);
    const stored = await db().query("SELECT graph,body_start_offset,coverage FROM logic_functions WHERE run_id=$1", [second.id]);
    expect(stored.rows).toEqual([{ graph: null, body_start_offset: null, coverage: "unsupported" }]);
    expect((await db().query("SELECT spring_evidence FROM logic_file_results WHERE id=$1", [javaId])).rows[0].spring_evidence).toEqual(evidence);
  });

  it("rejects invalid coverage and JSONB shapes, oversized graphs and per-file bounds", async () => {
    const snap = await snapshot();
    const run = await createRun(snap);
    await start(run);
    await rejectsConstraint(() => insertFile({ ...fileInput(run), coverage: "partial", reasons: [], functions: 1 }), "23514", "logic_file_results_coverage_check");
    await rejectsConstraint(() => insertFile({ ...fileInput(run), functions: 26 }), "23514", "logic_file_results_budget_check");
    await rejectsConstraint(() => insertFile({ ...fileInput(run), springCoverage: "complete", springEvidence: {} }), "23514", "logic_file_results_spring_coverage_check");
    const result = extractTypeScriptLogic(identity(run, TYPESCRIPT_LOGIC_EXTRACTOR_VERSION), snap.source);
    const resultId = await insertFile({ ...fileInput(run), functions: 1 });
    const fn = result.functions[0];
    await rejectsConstraint(() => insertFunction(resultId, { ...fn, graph: null } as LogicFunctionResult), "23514", "logic_functions_coverage_check");
    const huge = { ...fn.graph!, nodes: fn.graph!.nodes.map(node => ({ ...node, label: "x".repeat(65536) })) };
    await rejectsConstraint(() => insertFunction(resultId, { ...fn, graph: huge } as LogicFunctionResult), "23514", "logic_functions_graph_check");
    const bad = { ...fn.graph!, nodes: [] };
    await rejectsConstraint(() => insertFunction(resultId, { ...fn, graph: bad } as LogicFunctionResult), "23514", "logic_functions_graph_check");
    await db().query("UPDATE logic_runs SET status='failed',finished_at=now(),failure_code='logic_persistence_failed' WHERE id=$1", [run.id]);
    const java = await snapshot("class A {}", "java");
    const javaRun = await createRun(java, "fixture-java", true);
    await start(javaRun);
    const springInput: FileInput = { ...fileInput(javaRun), springCoverage: "complete" };
    await rejectsConstraint(() => insertFile({ ...springInput, springEvidence: {} }), "23514", "logic_file_results_spring_payload_check");
    const oversized = { declarations: [], evidence: [{ text: "x".repeat(65536) }], endpoints: [], diagnostics: [] };
    await rejectsConstraint(() => insertFile({ ...springInput, springEvidence: oversized }), "23514", "logic_file_results_spring_payload_check");
    const tooMany = { declarations: [], evidence: Array.from({ length: 513 }, () => ({})), endpoints: [], diagnostics: [] };
    await rejectsConstraint(() => insertFile({ ...springInput, springEvidence: tooMany }), "23514", "logic_file_results_spring_payload_check");
  });

  it("hides failed snapshots, incomplete child sets and newer failed runs behind the publication view", async () => {
    const snap = await snapshot();
    const prior = await createRun(snap);
    await start(prior);
    await completeTypeScript(prior);
    const failed = await createRun(snap, "fixture-2");
    await start(failed);
    await db().query("UPDATE logic_runs SET status='failed',finished_at=now(),failure_code='logic_timeout' WHERE id=$1", [failed.id]);
    expect(await published(failed)).toBe(false);
    const incomplete = await createRun(snap, "fixture-3");
    // Candidate selection takes the bounded deterministic prefix. Resource gaps
    // inside that prefix still require file outcomes, not a shorter manifest.
    await rejectsConstraint(() => db().query("UPDATE logic_runs SET files_total=0 WHERE id=$1", [incomplete.id]),
      "23514", "logic_runs_budget_check");
    await start(incomplete);
    // A direct writer can forge counters; the read-only view also checks actual child rows.
    await publish(incomplete, fileInput(incomplete), 0);
    expect(await published(incomplete)).toBe(false);
    const omitted = await createRun(snap, "fixture-4");
    await db().query("UPDATE logic_runs SET files_total=0,eligible_files_total=0 WHERE id=$1", [omitted.id]);
    await start(omitted);
    await db().query("UPDATE logic_runs SET status='succeeded',finished_at=now() WHERE id=$1", [omitted.id]);
    expect(await published(omitted)).toBe(false);
    expect(await published(prior)).toBe(true);
    const recommended = await db().query("SELECT id FROM logic_published_runs WHERE snapshot_id=$1 ORDER BY finished_at DESC,id DESC LIMIT 1", [snap.snapshotId]);
    expect(recommended.rows).toEqual([{ id: prior.id }]);
    const badSnapshot = await snapshot("function bad(){}", "typescript", "failed");
    const badRun = await createRun(badSnapshot);
    await start(badRun);
    await completeTypeScript(badRun);
    expect(await published(badRun)).toBe(false);

    // Even a dense and correctly counted manifest cannot swap the source-order IDs.
    const ordered = await snapshot("");
    const earlyFileId = randomUUID();
    await db().query(`INSERT INTO repository_files (id,indexing_job_id,path,extension,file_type,language,size_bytes,content,content_sha256)
      VALUES ($1,$2,'src/0.ts','.ts','source','TypeScript',0,'',$3)`, [earlyFileId, ordered.snapshotId, ordered.hash]);
    await db().query("UPDATE indexing_jobs SET files_total=2,files_processed=2 WHERE id=$1", [ordered.snapshotId]);
    const swapped = await createRun(ordered);
    await db().query("UPDATE logic_runs SET eligible_files_total=2,files_total=2 WHERE id=$1", [swapped.id]);
    await start(swapped);
    await insertFile(fileInput(swapped));
    await insertFile({ ...fileInput(swapped), fileId: earlyFileId, ordinal: 1 });
    await db().query("UPDATE logic_runs SET status='succeeded',finished_at=now(),files_processed=2 WHERE id=$1", [swapped.id]);
    expect(await published(swapped)).toBe(false);
  });

  it("rolls back a rejected batch without publishing its child rows or displacing an older result", async () => {
    const snap = await snapshot();
    const prior = await createRun(snap);
    await start(prior);
    await completeTypeScript(prior);
    const next = await createRun(snap, "fixture-retry");
    await start(next);
    const result = extractTypeScriptLogic(identity(next, TYPESCRIPT_LOGIC_EXTRACTOR_VERSION), snap.source);
    await db().query("SAVEPOINT logic_batch");
    const resultId = await insertFile({ ...fileInput(next), functions: result.functions.length });
    await insertFunction(resultId, result.functions[0]);
    await expect(insertFunction(resultId, result.functions[0], 1)).rejects.toMatchObject({ code: "23505", constraint: "logic_functions_run_key" });
    await db().query("ROLLBACK TO SAVEPOINT logic_batch");
    await db().query("RELEASE SAVEPOINT logic_batch");
    const counts = await db().query(`SELECT (SELECT count(*)::int FROM logic_file_results WHERE run_id=$1) AS files,
      (SELECT count(*)::int FROM logic_functions WHERE run_id=$1) AS functions, files_processed FROM logic_runs WHERE id=$1`, [next.id]);
    expect(counts.rows).toEqual([{ files: 0, functions: 0, files_processed: 0 }]);
    expect(await published(next)).toBe(false);
    expect(await published(prior)).toBe(true);
  });
});
