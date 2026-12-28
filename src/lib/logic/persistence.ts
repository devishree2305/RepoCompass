import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { getPool } from "../db/pool";
import type { AcquiredWorkerLockSession } from "../indexing/lifecycle";
import { LOGIC_LIMITS, type LogicRange } from "./contracts";
import { LOGIC_PERSISTENCE_LIMITS, InvalidLogicInput, LogicBudgetExceeded, copyJson, fileIdentity, integer, isHash, isUuid,
  logicVersions, requireBudget, requireInput, supportedVersions, validateFileInput, validateStoredFileInput, validateTotals,
  type Coverage, type FileSource, type LogicFileInput, type LogicProfile, type LogicVersions, type ManifestFile, type StoredLogicFileInput, type ValidatedFile } from "./persistence-validation";

type Client = Pick<PoolClient, "query">;
export type LogicRunStatus = "queued" | "running" | "succeeded" | "partial" | "failed";
export interface LogicRun extends LogicVersions {
  id: string; repositoryId: string; snapshotId: string; status: LogicRunStatus; attemptCount: number;
  eligibleFilesTotal: number; filesTotal: number; filesProcessed: number; functionsTotal: number;
  sourceBytes: number; astNodesVisited: number; resultBytes: number; elapsedMs: number;
  coverageReasons: string[]; failureCode: string | null;
}
export interface LogicRunScope { repositoryId: string; snapshotId: string; runId: string }
export interface LogicAttempt extends LogicRunScope { attemptCount: number }
export type LogicPersistenceResult<T> = { kind: "ok"; value: T } | { kind: FailureKind };
type FailureKind = "invalid_input" | "not_found" | "snapshot_unavailable" | "identity_conflict" | "invalid_transition" |
  "progress_conflict" | "resource_limit" | "worker_lock_lost" | "database_failure" | "busy";
export type ClaimLogicRunResult = LogicPersistenceResult<LogicRun> | { kind: "empty" };
export interface CreateLogicRunInput { repositoryId: string; snapshotId: string; profile: LogicProfile }
export const LOGIC_FAILURE_CODES = ["logic_interrupted", "logic_timeout", "logic_persistence_failed", "logic_unavailable", "unknown_error"] as const;
export type LogicFailureCode = (typeof LOGIC_FAILURE_CODES)[number];

const RUN_PROJECTION = `id, repository_id AS "repositoryId", snapshot_id AS "snapshotId", schema_version AS "schemaVersion",
  pipeline_version AS "pipelineVersion", typescript_extractor_version AS "typescriptExtractorVersion",
  java_cfg_extractor_version AS "javaCfgExtractorVersion", spring_extractor_version AS "springExtractorVersion",
  status, attempt_count AS "attemptCount", eligible_files_total AS "eligibleFilesTotal", files_total AS "filesTotal",
  files_processed AS "filesProcessed", functions_total AS "functionsTotal", source_bytes AS "sourceBytes",
  ast_nodes_visited AS "astNodesVisited", result_bytes AS "resultBytes", elapsed_ms AS "elapsedMs",
  coverage_reasons AS "coverageReasons", failure_code AS "failureCode"`;
const SCOPE = "id=$1 AND repository_id=$2 AND snapshot_id=$3";
const ELIGIBLE = `file_type='source' AND (extension IN ('.js','.jsx','.ts','.tsx') OR ($2::boolean AND extension='.java'))`;
const DEADLINE = `clock_timestamp() <= started_at + interval '60 seconds'`;
const ok = <T>(value: T): LogicPersistenceResult<T> => ({ kind: "ok", value });
const validScope = (scope: LogicRunScope) => !!scope && isUuid(scope.repositoryId) && isUuid(scope.snapshotId) && isUuid(scope.runId);
const validAttempt = (scope: LogicAttempt) => validScope(scope) && integer(scope.attemptCount, LOGIC_PERSISTENCE_LIMITS.attempts) && scope.attemptCount > 0;
const scopeValues = (scope: LogicRunScope) => [scope.runId, scope.repositoryId, scope.snapshotId];
export const logicAttempt = (run: LogicRun): LogicAttempt => ({ repositoryId: run.repositoryId, snapshotId: run.snapshotId, runId: run.id, attemptCount: run.attemptCount });

class Rejected extends Error { constructor(readonly kind: FailureKind) { super(kind); } }
function refuse(kind: FailureKind): never { throw new Rejected(kind); }
const activeClients = new WeakSet<object>();
const poisonedClients = new WeakSet<object>();
async function assertHeld(session: AcquiredWorkerLockSession) {
  let held = false;
  try { held = await session.assertHeld(); } catch { /* Lost connection has no usable lock. */ }
  if (!held) refuse("worker_lock_lost");
}

/** Every mutation uses the caller's exact advisory-lock client. A lost or uncertain
 * transaction is rolled back; an unusable client is fenced and discarded. */
async function transact<T>(session: AcquiredWorkerLockSession, action: (client: Client) => Promise<T>): Promise<T | { kind: FailureKind }> {
  if (!session?.client || typeof session.assertHeld !== "function") return { kind: "worker_lock_lost" };
  const client = session.client;
  if (poisonedClients.has(client)) return { kind: "worker_lock_lost" };
  if (activeClients.has(client)) return { kind: "busy" };
  activeClients.add(client);
  let began = false, uncertain = false;
  try {
    await assertHeld(session);
    uncertain = true;
    await client.query("BEGIN"); began = true; uncertain = false;
    await assertHeld(session);
    const result = await action(client);
    await assertHeld(session);
    uncertain = true;
    await client.query("COMMIT"); began = false; uncertain = false;
    return result;
  } catch (error) {
    if (began) {
      try { await client.query("ROLLBACK"); }
      catch { uncertain = true; }
    }
    if (uncertain) {
      poisonedClients.add(client);
      try { (client as Partial<PoolClient>).release?.(true); } catch { /* Keep the client fenced. */ }
      return { kind: "database_failure" };
    }
    if (error instanceof Rejected) return { kind: error.kind };
    if (error instanceof LogicBudgetExceeded || (error instanceof Error && error.message === "resource_limit")) return { kind: "resource_limit" };
    if (error instanceof InvalidLogicInput) return { kind: "invalid_input" };
    return { kind: "database_failure" };
  } finally { activeClients.delete(client); }
}

async function successfulSnapshot(client: Client, repositoryId: string, snapshotId: string) {
  const result = await client.query<{ status: string }>(
    "SELECT status FROM indexing_jobs WHERE id=$1 AND repository_id=$2 FOR SHARE", [snapshotId, repositoryId]);
  if (result.rows[0]?.status !== "succeeded") refuse("snapshot_unavailable");
}

async function manifest(client: Client, snapshotId: string, java: boolean): Promise<{ eligible: number; files: ManifestFile[] }> {
  const result = await client.query<ManifestFile & { eligible: number }>(`SELECT id AS "fileId", path AS "relativePath",
    CASE WHEN extension IN ('.js','.jsx') THEN 'javascript' WHEN extension IN ('.ts','.tsx') THEN 'typescript' ELSE 'java' END AS language,
    content_sha256 AS "contentSha256", octet_length(content) AS "storedBytes",
    (row_number() OVER (ORDER BY path COLLATE "C",id)-1)::integer AS ordinal, (count(*) OVER ())::integer AS eligible
    FROM repository_files WHERE indexing_job_id=$1 AND ${ELIGIBLE}
    ORDER BY path COLLATE "C",id LIMIT 100`, [snapshotId, java]);
  const eligible = result.rows[0]?.eligible ?? 0;
  const files = result.rows.map(row => ({ fileId: row.fileId, ordinal: row.ordinal, relativePath: row.relativePath,
    language: row.language, contentSha256: row.contentSha256, storedBytes: row.storedBytes }));
  if (!integer(eligible, 2147483647) || files.length !== Math.min(eligible, LOGIC_LIMITS.filesPerRun) ||
      files.some((file, ordinal) => file.ordinal !== ordinal || !isUuid(file.fileId) ||
        (file.contentSha256 !== null && !isHash(file.contentSha256)) || (file.storedBytes !== null && !integer(file.storedBytes, 2147483647)) ||
        (file.storedBytes === null) !== (file.contentSha256 === null))) refuse("identity_conflict");
  return { eligible, files };
}

async function currentManifest(client: Client, run: LogicRun): Promise<ManifestFile[]> {
  const selected = await manifest(client, run.snapshotId, run.javaCfgExtractorVersion !== null);
  if (selected.eligible !== run.eligibleFilesTotal || selected.files.length !== run.filesTotal) refuse("identity_conflict");
  return selected.files;
}

async function loadSource(client: Client, run: LogicRun, file: ManifestFile, admit = true, lock = true): Promise<FileSource> {
  const row = (await client.query<{ contentSha256: string | null; storedBytes: number | null; source: string | null; relativePath: string }>(
    `SELECT path AS "relativePath", content_sha256 AS "contentSha256", octet_length(content) AS "storedBytes",
      CASE WHEN $4::boolean AND octet_length(content) <= $3 THEN content ELSE NULL END AS source
      FROM repository_files WHERE id=$1 AND indexing_job_id=$2 AND file_type='source'
      AND CASE $5::text WHEN 'javascript' THEN extension IN ('.js','.jsx') WHEN 'typescript' THEN extension IN ('.ts','.tsx')
        WHEN 'java' THEN extension='.java' ELSE false END ${lock ? "FOR SHARE" : ""}`,
    [file.fileId, run.snapshotId, LOGIC_LIMITS.sourceBytesPerFile, admit, file.language])).rows[0];
  if (!row || row.contentSha256 !== file.contentSha256 || row.storedBytes !== file.storedBytes || row.relativePath !== file.relativePath) refuse("identity_conflict");
  if (row.source !== null && (!row.source.isWellFormed() || row.source.includes("\0") || Buffer.byteLength(row.source) !== row.storedBytes ||
    createHash("sha256").update(row.source).digest("hex") !== row.contentSha256)) refuse("identity_conflict");
  if (admit && row.source === null && row.storedBytes !== null && row.storedBytes <= LOGIC_LIMITS.sourceBytesPerFile) refuse("identity_conflict");
  return { ...file, source: row.source };
}

async function lockedRun(client: Client, scope: LogicRunScope): Promise<LogicRun> {
  const row = (await client.query<LogicRun>(`SELECT ${RUN_PROJECTION} FROM logic_runs WHERE ${SCOPE} FOR UPDATE`, scopeValues(scope))).rows[0];
  if (!row) refuse("not_found");
  if (!supportedVersions(row)) refuse("identity_conflict");
  return row;
}
async function runningRun(client: Client, attempt: LogicAttempt, deadline = true): Promise<LogicRun> {
  const run = await lockedRun(client, attempt);
  if (run.status !== "running" || run.attemptCount !== attempt.attemptCount) refuse("invalid_transition");
  await successfulSnapshot(client, run.repositoryId, run.snapshotId);
  if (deadline && !(await client.query<{ within: boolean }>(`SELECT ${DEADLINE} AS "within" FROM logic_runs WHERE id=$1`, [run.id])).rows[0]?.within) refuse("resource_limit");
  return run;
}

/** Version-tuple identity is deterministic; the UUID is a storage key only. */
export async function createLogicRun(input: CreateLogicRunInput, session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<{ run: LogicRun; created: boolean }>> {
  if (!input || !isUuid(input.repositoryId) || !isUuid(input.snapshotId) || !["typescript", "java", "spring"].includes(input.profile)) return { kind: "invalid_input" };
  const { repositoryId, snapshotId, profile } = input;
  return transact(session, async client => ok(await createRun(client, repositoryId, snapshotId, logicVersions(profile))));
}

async function createRun(client: Client, repositoryId: string, snapshotId: string, v: LogicVersions) {
    await successfulSnapshot(client, repositoryId, snapshotId);
    const selected = await manifest(client, snapshotId, v.javaCfgExtractorVersion !== null);
    const versionValues = [snapshotId, v.schemaVersion, v.pipelineVersion, v.typescriptExtractorVersion, v.javaCfgExtractorVersion, v.springExtractorVersion];
    const inserted = await client.query<LogicRun>(`INSERT INTO logic_runs
      (snapshot_id,schema_version,pipeline_version,typescript_extractor_version,java_cfg_extractor_version,spring_extractor_version,
       id,repository_id,eligible_files_total,files_total)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT ON CONSTRAINT logic_runs_version_key DO NOTHING RETURNING ${RUN_PROJECTION}`,
      [...versionValues, randomUUID(), repositoryId, selected.eligible, selected.files.length]);
    const existing = inserted.rows[0] ?? (await client.query<LogicRun>(`SELECT ${RUN_PROJECTION} FROM logic_runs
      WHERE snapshot_id=$1 AND schema_version=$2 AND pipeline_version=$3 AND typescript_extractor_version=$4
      AND java_cfg_extractor_version IS NOT DISTINCT FROM $5::text AND spring_extractor_version IS NOT DISTINCT FROM $6::text FOR UPDATE`, versionValues)).rows[0];
    if (!existing || existing.repositoryId !== repositoryId || existing.eligibleFilesTotal !== selected.eligible || existing.filesTotal !== selected.files.length) refuse("identity_conflict");
    return { run: existing, created: inserted.rows.length === 1 };
}

/** Admit a bounded, deterministic prefix of successful snapshots missing this exact profile. */
export async function reconcileSuccessfulLogicSnapshots(profile: LogicProfile, session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<{ examined: number; scheduled: number }>> {
  if (!["typescript", "java", "spring"].includes(profile)) return { kind: "invalid_input" };
  const v = logicVersions(profile);
  return transact(session, async client => {
    const candidates = await client.query<{ repositoryId: string; snapshotId: string }>(`SELECT job.repository_id AS "repositoryId",job.id AS "snapshotId"
      FROM indexing_jobs job WHERE job.status='succeeded' AND NOT EXISTS (
        SELECT 1 FROM logic_runs run WHERE run.snapshot_id=job.id AND run.schema_version=$1 AND run.pipeline_version=$2
          AND run.typescript_extractor_version=$3 AND run.java_cfg_extractor_version IS NOT DISTINCT FROM $4::text
          AND run.spring_extractor_version IS NOT DISTINCT FROM $5::text)
      ORDER BY job.finished_at,job.id LIMIT $6`, [v.schemaVersion, v.pipelineVersion, v.typescriptExtractorVersion,
      v.javaCfgExtractorVersion, v.springExtractorVersion, LOGIC_PERSISTENCE_LIMITS.batchFiles]);
    let scheduled = 0;
    for (const candidate of candidates.rows) {
      const result = await createRun(client, candidate.repositoryId, candidate.snapshotId, v);
      if (result.created) scheduled++;
    }
    return ok({ examined: candidates.rows.length, scheduled });
  });
}

async function claim(session: AcquiredWorkerLockSession, scope?: LogicRunScope, profile?: LogicProfile): Promise<ClaimLogicRunResult> {
  return transact(session, async client => {
    const v = logicVersions(profile ?? "spring");
    const selected = (await client.query<LogicRun>(`SELECT ${RUN_PROJECTION.split(",").map(part => part.trim().replace(/^([a-z_]+)/, "run.$1")).join(", ")}
      FROM logic_runs run JOIN indexing_jobs snapshot ON snapshot.id=run.snapshot_id AND snapshot.repository_id=run.repository_id
      WHERE run.status='queued' AND snapshot.status='succeeded' AND run.attempt_count<3
      AND run.schema_version=$1 AND run.pipeline_version=$2 AND run.typescript_extractor_version=$3
      AND (run.java_cfg_extractor_version IS NULL OR run.java_cfg_extractor_version=$4)
      AND (run.spring_extractor_version IS NULL OR run.spring_extractor_version=$5)
      AND (NOT $9::boolean OR (run.java_cfg_extractor_version IS NOT DISTINCT FROM $4::text AND run.spring_extractor_version IS NOT DISTINCT FROM $5::text))
      AND NOT EXISTS (SELECT 1 FROM logic_runs WHERE status='running')
      AND ($6::uuid IS NULL OR run.id=$6 AND run.repository_id=$7 AND run.snapshot_id=$8)
      ORDER BY run.created_at,run.id FOR UPDATE OF run SKIP LOCKED LIMIT 1`,
      [v.schemaVersion, v.pipelineVersion, v.typescriptExtractorVersion, v.javaCfgExtractorVersion, v.springExtractorVersion,
        scope?.runId ?? null, scope?.repositoryId ?? null, scope?.snapshotId ?? null, profile !== undefined])).rows[0];
    if (!selected) return { kind: "empty" } as const;
    await successfulSnapshot(client, selected.repositoryId, selected.snapshotId);
    await currentManifest(client, selected);
    if ((await client.query<{ present: boolean }>("SELECT EXISTS (SELECT 1 FROM logic_file_results WHERE run_id=$1) AS present", [selected.id])).rows[0]?.present) refuse("progress_conflict");
    const updated = (await client.query<LogicRun>(`UPDATE logic_runs SET status='running',attempt_count=attempt_count+1,started_at=clock_timestamp()
      WHERE id=$1 AND status='queued' AND attempt_count=$2 RETURNING ${RUN_PROJECTION}`, [selected.id, selected.attemptCount])).rows[0];
    if (!updated) refuse("invalid_transition");
    return ok(updated);
  });
}
export function claimNextQueuedLogicRun(session: AcquiredWorkerLockSession, profile?: LogicProfile): Promise<ClaimLogicRunResult> {
  if (profile !== undefined && !["typescript", "java", "spring"].includes(profile)) return Promise.resolve({ kind: "invalid_input" });
  return claim(session, undefined, profile);
}
export function startLogicRun(scope: LogicRunScope, session: AcquiredWorkerLockSession): Promise<ClaimLogicRunResult> {
  return validScope(scope) ? claim(session, { ...scope }) : Promise.resolve({ kind: "invalid_input" });
}

export async function getLogicManifest(attempt: LogicAttempt, session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<ManifestFile[]>> {
  if (!validAttempt(attempt)) return { kind: "invalid_input" };
  const scope = { ...attempt };
  return transact(session, async client => { const run = await runningRun(client, scope); return ok(await currentManifest(client, run)); });
}
export async function getLogicSource(attempt: LogicAttempt, fileId: string, session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<FileSource>> {
  if (!validAttempt(attempt) || !isUuid(fileId)) return { kind: "invalid_input" };
  const scope = { ...attempt };
  return transact(session, async client => {
    const run = await runningRun(client, scope);
    const file = (await currentManifest(client, run)).find(item => item.fileId === fileId);
    if (!file) refuse("not_found");
    const admit = file.storedBytes === null || run.sourceBytes + file.storedBytes <= LOGIC_LIMITS.sourceBytesPerRun;
    return ok(await loadSource(client, run, file, admit));
  });
}

const rangeValues = (range: LogicRange | null) => range ? [range.start.offset, range.end.offset, range.start.line, range.start.column,
  range.end.line, range.end.column] : [null, null, null, null, null, null];
async function insertFile(client: Client, run: LogicRun, file: ValidatedFile) {
  const id = randomUUID(), m = file.manifest, u = file.usage;
  // PostgreSQL JSONB canonical text may be wider than compact JS JSON. Check its
  // actual per-payload size before inserts, leaving the schema check authoritative.
  const payloads = [file.diagnostics, ...(file.springEvidence ? [file.springEvidence] : []), ...file.functions.flatMap(fn => fn.graph ? [fn.graph] : [])]
    .map(payload => JSON.stringify(payload));
  const within = (await client.query<{ within: boolean }>(`SELECT coalesce(max(octet_length(payload::jsonb::text)),0) <= $2 AS "within"
    FROM unnest($1::text[]) AS payloads(payload)`, [payloads, LOGIC_LIMITS.responseBytesPerFunction])).rows[0]?.within;
  requireBudget(within);
  await client.query(`INSERT INTO logic_file_results (id,run_id,snapshot_id,file_id,ordinal,language,content_sha256,coverage,reasons,
    function_count,source_bytes,ast_nodes_visited,elapsed_ms,diagnostics,spring_coverage,spring_reasons,spring_evidence)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17::jsonb)`,
    [id, run.id, run.snapshotId, m.fileId, m.ordinal, m.language, m.contentSha256, file.coverage, file.reasons, u.functions,
      u.sourceBytes, u.astNodesVisited, u.elapsedMs, JSON.stringify(file.diagnostics), file.springCoverage, file.springReasons,
      file.springEvidence === null ? null : JSON.stringify(file.springEvidence)]);
  // At most 25 functions per file; one bounded multi-value insert avoids one network round trip per graph.
  if (!file.functions.length) return;
  const parameters: unknown[] = [];
  const rows = file.functions.map((fn, ordinal) => {
    const values = [randomUUID(), id, run.id, run.snapshotId, m.fileId, ordinal, fn.definition.id, fn.definition.name,
      fn.coverage, fn.reasons, ...rangeValues(fn.definition.declaration), ...rangeValues(fn.definition.body), fn.graph === null ? null : JSON.stringify(fn.graph)];
    const placeholders = values.map((_, i) => `$${parameters.length + i + 1}${i === 22 ? "::jsonb" : ""}`);
    parameters.push(...values); return `(${placeholders.join(",")})`;
  });
  await client.query(`INSERT INTO logic_functions (id,file_result_id,run_id,snapshot_id,file_id,ordinal,function_key,name,coverage,reasons,
    declaration_start_offset,declaration_end_offset,declaration_start_line,declaration_start_column,declaration_end_line,declaration_end_column,
    body_start_offset,body_end_offset,body_start_line,body_start_column,body_end_line,body_end_column,graph) VALUES ${rows.join(",")}`, parameters);
}

async function storageWithinBudget(client: Client, runId: string, reserveBytes = 0) {
  const facts = (await client.query<{ within: boolean }>(`SELECT
    (SELECT coalesce(sum(octet_length(diagnostics::text)+coalesce(octet_length(spring_evidence::text),0)),0) FROM logic_file_results WHERE run_id=$1)
    + (SELECT coalesce(sum(octet_length(graph::text)),0) FROM logic_functions WHERE run_id=$1) <= $2 AS "within"`,
    [runId, LOGIC_LIMITS.resultBytesPerRun - reserveBytes])).rows[0];
  if (!facts?.within) refuse("resource_limit");
}

function checkedFile(validate: () => ValidatedFile) {
  try { return validate(); }
  catch (error) {
    if (error instanceof LogicBudgetExceeded || (error instanceof Error && ["resource_limit", "result_size_limit"].includes(error.message))) throw new LogicBudgetExceeded();
    throw new InvalidLogicInput();
  }
}

export async function persistLogicBatch(attempt: LogicAttempt, values: readonly LogicFileInput[], session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<LogicRun>> {
  if (!validAttempt(attempt)) return { kind: "invalid_input" };
  const scope = { ...attempt };
  let inputs: LogicFileInput[];
  try {
    requireInput(Array.isArray(values) && values.length > 0 && values.length <= LOGIC_PERSISTENCE_LIMITS.batchFiles);
    inputs = copyJson(values) as LogicFileInput[];
    requireInput(inputs.every(input => input && isUuid(input.fileId) && integer(input.ordinal, 99) && (input.contentSha256 === null || isHash(input.contentSha256))));
  } catch (error) { return { kind: error instanceof LogicBudgetExceeded ? "resource_limit" : "invalid_input" }; }
  return transact(session, async client => {
    const run = await runningRun(client, scope);
    const files = await currentManifest(client, run);
    if (run.filesProcessed + inputs.length > files.length) refuse("progress_conflict");
    let sourceBytes = run.sourceBytes, astNodes = run.astNodesVisited, functions = run.functionsTotal, elapsed = run.elapsedMs,
      resultBytes = run.resultBytes, batchFunctionBytes = 0;
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i], file = files[run.filesProcessed + i];
      if (input.ordinal !== file.ordinal || input.fileId !== file.fileId) refuse("progress_conflict");
      if (input.kind === "extracted") requireBudget(file.storedBytes !== null && file.storedBytes <= LOGIC_LIMITS.sourceBytesPerFile && sourceBytes + file.storedBytes <= LOGIC_LIMITS.sourceBytesPerRun);
      const source = await loadSource(client, run, file, input.kind === "extracted");
      const accepted = checkedFile(() => validateFileInput(input, source, run));
      sourceBytes += accepted.usage.sourceBytes; astNodes += accepted.usage.astNodesVisited; functions += accepted.usage.functions;
      elapsed += accepted.usage.elapsedMs; resultBytes += accepted.resultBytes; batchFunctionBytes += accepted.functionBytes;
      validateTotals(run.filesProcessed + i + 1, sourceBytes, astNodes, functions, elapsed, batchFunctionBytes, resultBytes);
      await insertFile(client, run, accepted);
    }
    // Each remaining selected file needs at least the canonical empty diagnostics
    // array, even when its extraction must be explicitly skipped.
    await storageWithinBudget(client, run.id, 2 * (run.filesTotal - run.filesProcessed - inputs.length));
    const updated = (await client.query<LogicRun>(`UPDATE logic_runs SET files_processed=$4, functions_total=$5, source_bytes=$6,
      ast_nodes_visited=$7, result_bytes=$8, elapsed_ms=$9 WHERE ${SCOPE} AND status='running' AND attempt_count=$10
      AND ${DEADLINE} RETURNING ${RUN_PROJECTION}`, [...scopeValues(scope), run.filesProcessed + inputs.length, functions,
      sourceBytes, astNodes, resultBytes, elapsed, scope.attemptCount])).rows[0];
    if (!updated) refuse("resource_limit");
    return ok(updated);
  });
}

interface StoredFile {
  id: string; fileId: string; ordinal: number; language: ManifestFile["language"]; contentSha256: string | null; coverage: Coverage;
  reasons: string[]; functionCount: number; sourceBytes: number; astNodesVisited: number; elapsedMs: number; diagnostics: unknown;
  springCoverage: Coverage | null; springReasons: string[]; springEvidence: unknown;
}
interface StoredFunction {
  functionKey: string; name: string | null; coverage: Coverage; reasons: string[]; ordinal: number;
  declaration: LogicRange; body: LogicRange | null; graph: unknown;
}
async function readStoredFunctions(client: Client, run: LogicRun, file: ManifestFile, resultId: string): Promise<StoredFunction[]> {
  // Construct the original range shapes from relational coordinates, then revalidate against source.
  const range = (prefix: "declaration" | "body") => `jsonb_build_object('start',jsonb_build_object('offset',${prefix}_start_offset,'line',${prefix}_start_line,'column',${prefix}_start_column),
    'end',jsonb_build_object('offset',${prefix}_end_offset,'line',${prefix}_end_line,'column',${prefix}_end_column))`;
  return (await client.query<StoredFunction>(`SELECT function_key AS "functionKey",name,coverage,reasons,ordinal,
    ${range("declaration")} AS declaration, CASE WHEN body_start_offset IS NULL THEN NULL ELSE ${range("body")} END AS body, graph
    FROM logic_functions WHERE file_result_id=$1 AND run_id=$2 AND snapshot_id=$3 AND file_id=$4 ORDER BY ordinal LIMIT 26`,
    [resultId, run.id, run.snapshotId, file.fileId])).rows;
}

/** Revalidate retained row shapes, source, evidence and combined usage without
 * reconstructing individual Java-mode responses whose observations were not stored. */
async function validateStored(client: Client, run: LogicRun, file: ManifestFile, stored: StoredFile, lock = true): Promise<ValidatedFile> {
  if (stored.fileId !== file.fileId || stored.ordinal !== file.ordinal || stored.language !== file.language || stored.contentSha256 !== file.contentSha256) refuse("progress_conflict");
  const rows = await readStoredFunctions(client, run, file, stored.id);
  if (rows.length !== stored.functionCount || rows.some((row, index) => row.ordinal !== index)) refuse("progress_conflict");
  const base = { fileId: file.fileId, ordinal: file.ordinal, contentSha256: file.contentSha256 };
  const skipReason = stored.reasons[0];
  let input: StoredLogicFileInput;
  if (stored.coverage === "unsupported" && stored.reasons.length === 1 && ["source_unavailable", "resource_limit", "invalid_source"].includes(skipReason) &&
      rows.length === 0 && stored.sourceBytes === 0 && stored.astNodesVisited === 0 && stored.elapsedMs === 0 && stored.springEvidence === null) {
    input = { ...base, kind: "skipped", reason: skipReason as "source_unavailable" | "resource_limit" | "invalid_source" };
  } else {
    const identity = fileIdentity(run, file);
    const functions = rows.map(row => ({ file: identity, definition: { id: row.functionKey, name: row.name, declaration: row.declaration, body: row.body },
      coverage: row.coverage, reasons: row.reasons, graph: row.graph }));
    const spring = stored.springEvidence;
    input = { ...base, kind: "stored", cfg: { coverage: stored.coverage, reasons: stored.reasons, functions,
      ...(file.language === "java" ? { diagnostics: stored.diagnostics } : {}) },
      usage: { sourceBytes: stored.sourceBytes, astNodesVisited: stored.astNodesVisited, functions: rows.length, elapsedMs: stored.elapsedMs },
      spring: spring !== null ? { coverage: stored.springCoverage, reasons: stored.springReasons, envelope: spring } :
        stored.springCoverage === "unsupported" && stored.springReasons.length === 1 && stored.springReasons[0] === "resource_limit" ? { kind: "skipped", reason: "resource_limit" } : null };
  }
  const source = await loadSource(client, run, file, input.kind === "stored", lock);
  const checked = checkedFile(() => validateStoredFileInput(input, source, run));
  if (checked.coverage !== stored.coverage || checked.springCoverage !== stored.springCoverage ||
      JSON.stringify(checked.springReasons) !== JSON.stringify(stored.springReasons) || checked.usage.sourceBytes !== stored.sourceBytes ||
      checked.usage.astNodesVisited !== stored.astNodesVisited || checked.usage.elapsedMs !== stored.elapsedMs ||
      !isDeepStrictEqual(checked.diagnostics, stored.diagnostics) ||
      checked.functions.some((fn, i) => fn.definition.id !== rows[i]?.functionKey)) refuse("progress_conflict");
  return checked;
}

export async function completeLogicRun(attempt: LogicAttempt, session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<LogicRun>> {
  if (!validAttempt(attempt)) return { kind: "invalid_input" };
  const scope = { ...attempt };
  return transact(session, async client => {
    const run = await runningRun(client, scope);
    const files = await currentManifest(client, run);
    if (run.filesProcessed !== files.length) refuse("progress_conflict");
    await storageWithinBudget(client, run.id);
    const stored = (await client.query<StoredFile>(`SELECT id,file_id AS "fileId",ordinal,language,content_sha256 AS "contentSha256",coverage,reasons,
      function_count AS "functionCount",source_bytes AS "sourceBytes",ast_nodes_visited AS "astNodesVisited",elapsed_ms AS "elapsedMs",diagnostics,
      spring_coverage AS "springCoverage",spring_reasons AS "springReasons",spring_evidence AS "springEvidence"
      FROM logic_file_results WHERE run_id=$1 AND snapshot_id=$2 ORDER BY ordinal LIMIT 101`, [run.id, run.snapshotId])).rows;
    if (stored.length !== files.length) refuse("progress_conflict");
    const reasons = new Set<string>();
    if (run.eligibleFilesTotal > files.length) reasons.add("file_limit");
    let sourceBytes = 0, astNodes = 0, functions = 0, elapsed = 0, resultBytes = 0, functionBytes = 0;
    for (let i = 0; i < files.length; i++) {
      const checked = await validateStored(client, run, files[i], stored[i]);
      sourceBytes += checked.usage.sourceBytes; astNodes += checked.usage.astNodesVisited; functions += checked.usage.functions;
      elapsed += checked.usage.elapsedMs; resultBytes += checked.resultBytes; functionBytes += checked.functionBytes;
      for (const reason of [...checked.reasons, ...checked.springReasons]) reasons.add(reason);
      validateTotals(i + 1, sourceBytes, astNodes, functions, elapsed, functionBytes, resultBytes);
    }
    if (sourceBytes !== run.sourceBytes || astNodes !== run.astNodesVisited || functions !== run.functionsTotal || elapsed !== run.elapsedMs || resultBytes !== run.resultBytes) refuse("progress_conflict");
    requireBudget(reasons.size <= LOGIC_PERSISTENCE_LIMITS.reasons);
    const updated = (await client.query<LogicRun>(`UPDATE logic_runs SET status=$4,finished_at=clock_timestamp(),coverage_reasons=$5
      WHERE ${SCOPE} AND status='running' AND attempt_count=$6 AND files_processed=files_total AND ${DEADLINE} RETURNING ${RUN_PROJECTION}`,
      [...scopeValues(scope), reasons.size ? "partial" : "succeeded", [...reasons].sort(), scope.attemptCount])).rows[0];
    if (!updated) refuse("resource_limit");
    const published = (await client.query<{ id: string }>(`SELECT id FROM logic_published_runs WHERE ${SCOPE}`, scopeValues(scope))).rows[0];
    if (!published) refuse("progress_conflict");
    return ok(updated);
  });
}

export async function failLogicRun(attempt: LogicAttempt, code: LogicFailureCode, session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<LogicRun>> {
  if (!validAttempt(attempt) || !LOGIC_FAILURE_CODES.includes(code)) return { kind: "invalid_input" };
  const scope = { ...attempt };
  return transact(session, async client => {
    const run = await lockedRun(client, scope);
    if (run.status !== "running" || run.attemptCount !== scope.attemptCount) refuse("invalid_transition");
    const updated = (await client.query<LogicRun>(`UPDATE logic_runs SET status='failed',finished_at=clock_timestamp(),failure_code=$4
      WHERE ${SCOPE} AND status='running' AND attempt_count=$5 RETURNING ${RUN_PROJECTION}`, [...scopeValues(scope), code, scope.attemptCount])).rows[0];
    if (!updated) refuse("invalid_transition"); return ok(updated);
  });
}

async function resetUnpublished(client: Client, run: LogicRun) {
  await successfulSnapshot(client, run.repositoryId, run.snapshotId);
  await currentManifest(client, run);
  await client.query("DELETE FROM logic_file_results WHERE run_id=$1 AND snapshot_id=$2", [run.id, run.snapshotId]);
  const updated = (await client.query<LogicRun>(`UPDATE logic_runs SET status='queued',started_at=NULL,finished_at=NULL,failure_code=NULL,
    files_processed=0,functions_total=0,source_bytes=0,ast_nodes_visited=0,result_bytes=0,elapsed_ms=0,coverage_reasons='{}'::text[]
    WHERE id=$1 AND snapshot_id=$2 AND status IN ('running','failed') AND attempt_count=$3 AND attempt_count<3 RETURNING ${RUN_PROJECTION}`,
    [run.id, run.snapshotId, run.attemptCount])).rows[0];
  if (!updated) refuse("invalid_transition"); return updated;
}
export async function retryFailedLogicRun(attempt: LogicAttempt, session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<LogicRun>> {
  if (!validAttempt(attempt)) return { kind: "invalid_input" };
  const scope = { ...attempt };
  return transact(session, async client => {
    const run = await lockedRun(client, scope);
    if (run.status !== "failed" || run.attemptCount !== scope.attemptCount || run.attemptCount >= LOGIC_PERSISTENCE_LIMITS.attempts ||
        !LOGIC_FAILURE_CODES.some(code => code === run.failureCode)) refuse("invalid_transition");
    return ok(await resetUnpublished(client, run));
  });
}

/** Intended for startup recovery after acquiring the shared advisory lock. One
 * running row is permitted by the schema; no scheduler is introduced here. */
export async function recoverInterruptedLogicRun(session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<LogicRun | null>> {
  return transact(session, async client => {
    const run = (await client.query<LogicRun>(`SELECT ${RUN_PROJECTION} FROM logic_runs WHERE status='running' FOR UPDATE LIMIT 1`)).rows[0];
    if (!run) return ok(null);
    const supported = supportedVersions(run);
    if (supported && run.attemptCount < LOGIC_PERSISTENCE_LIMITS.attempts) {
      const snapshot = await client.query<{ status: string }>("SELECT status FROM indexing_jobs WHERE id=$1 AND repository_id=$2 FOR SHARE", [run.snapshotId, run.repositoryId]);
      if (snapshot.rows[0]?.status === "succeeded") {
        // A mismatched immutable manifest cannot be retried. Fail it explicitly to
        // release the global running slot; unrelated database errors still roll back.
        try { return ok(await resetUnpublished(client, run)); }
        catch (error) { if (!(error instanceof Rejected && error.kind === "identity_conflict")) throw error; }
      }
    }
    // Unsupported versions can release the global running slot through a generic
    // terminal transition. Their stored evidence and prior publications are untouched.
    const scope = logicAttempt(run);
    const failed = (await client.query<LogicRun>(`UPDATE logic_runs SET status='failed',finished_at=clock_timestamp(),failure_code=$4
      WHERE ${SCOPE} AND status='running' AND attempt_count=$5 RETURNING ${RUN_PROJECTION}`,
      [...scopeValues(scope), supported ? "logic_interrupted" : "logic_unavailable", scope.attemptCount])).rows[0];
    if (!failed) refuse("invalid_transition"); return ok(failed);
  });
}

/** Read only the independent publication view, within the requested snapshot. */
export async function getPublishedLogicRun(scope: Omit<LogicRunScope, "runId"> & { runId?: string },
  options: { pool?: Pick<Pool, "query"> } = {}): Promise<LogicPersistenceResult<LogicRun | null>> {
  if (!scope || !isUuid(scope.repositoryId) || !isUuid(scope.snapshotId) || (scope.runId !== undefined && !isUuid(scope.runId))) return { kind: "invalid_input" };
  const v = logicVersions("spring");
  try {
    const row = (await (options.pool ?? getPool()).query<LogicRun>(`SELECT ${RUN_PROJECTION} FROM logic_published_runs
      WHERE repository_id=$1 AND snapshot_id=$2 AND ($3::uuid IS NULL OR id=$3)
      AND schema_version=$4 AND pipeline_version=$5 AND typescript_extractor_version=$6
      AND (java_cfg_extractor_version IS NULL OR java_cfg_extractor_version=$7)
      AND (spring_extractor_version IS NULL OR spring_extractor_version=$8)
      ORDER BY finished_at DESC,id DESC LIMIT 1`,
      [scope.repositoryId, scope.snapshotId, scope.runId ?? null, v.schemaVersion, v.pipelineVersion, v.typescriptExtractorVersion, v.javaCfgExtractorVersion, v.springExtractorVersion])).rows[0];
    return ok(row && supportedVersions(row) ? row : null);
  } catch { return { kind: "database_failure" }; }
}

/** Consistent read-only snapshot for publication and source revalidation. */
async function readTransaction<T>(pool: Pick<Pool, "connect">, read: (client: PoolClient) => Promise<T>): Promise<LogicPersistenceResult<T>> {
  let client: PoolClient | undefined;
  let discard = false;
  try {
    client = await pool.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '2500ms'");
    const value = await read(client);
    await client.query("COMMIT");
    return ok(value);
  } catch (error) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
    }
    return { kind: error instanceof Rejected && error.kind === "not_found" ? "not_found" : "database_failure" };
  } finally { client?.release(discard); }
}

export async function readLogicStatus(scope: { repositoryId: string; snapshotId: string }, pool?: Pick<Pool, "connect">) {
  if (!isUuid(scope.repositoryId) || !isUuid(scope.snapshotId)) return { kind: "invalid_input" } as const;
  try {
    return await readTransaction(pool ?? getPool(), async client => {
      const snapshot = (await client.query<{ commitSha: string }>(`SELECT commit_sha AS "commitSha" FROM indexing_jobs
        WHERE repository_id=$1 AND id=$2 AND status='succeeded'`, [scope.repositoryId, scope.snapshotId])).rows[0];
      if (!snapshot) refuse("not_found");
      const rows = (await client.query<LogicRun & { published: boolean }>(`SELECT ${RUN_PROJECTION},
        EXISTS (SELECT 1 FROM logic_published_runs p WHERE p.id=logic_runs.id AND p.repository_id=$1 AND p.snapshot_id=$2) AS published
        FROM logic_runs WHERE repository_id=$1 AND snapshot_id=$2 ORDER BY created_at DESC,id DESC LIMIT 21`,
        [scope.repositoryId, scope.snapshotId])).rows;
      return { ...scope, commitSha: snapshot.commitSha, runsTruncated: rows.length > 20,
        runs: rows.slice(0, 20).map(row => ({ ...row, published: row.published && supportedVersions(row), supported: supportedVersions(row) })) };
    });
  } catch { return { kind: "database_failure" } as const; }
}

export async function readPublishedLogicFile(scope: LogicRunScope & { fileId: string }, pool?: Pick<Pool, "connect">) {
  if (!validScope(scope) || !isUuid(scope.fileId)) return { kind: "invalid_input" } as const;
  try {
    return await readTransaction(pool ?? getPool(), async client => {
      const selected = await getPublishedLogicRun(scope, { pool: client });
      if (selected.kind !== "ok") refuse("database_failure");
      const run = selected.value;
      if (!run) refuse("not_found");
      const file = (await currentManifest(client, run)).find(item => item.fileId === scope.fileId);
      if (!file) refuse("not_found");
      const stored = (await client.query<StoredFile>(`SELECT id,file_id AS "fileId",ordinal,language,content_sha256 AS "contentSha256",coverage,reasons,
        function_count AS "functionCount",source_bytes AS "sourceBytes",ast_nodes_visited AS "astNodesVisited",elapsed_ms AS "elapsedMs",diagnostics,
        spring_coverage AS "springCoverage",spring_reasons AS "springReasons",spring_evidence AS "springEvidence"
        FROM logic_file_results WHERE run_id=$1 AND snapshot_id=$2 AND file_id=$3`, [run.id, run.snapshotId, file.fileId])).rows[0];
      if (!stored) refuse("not_found");
      return { run, file: await validateStored(client, run, file, stored, false) };
    });
  } catch { return { kind: "database_failure" } as const; }
}
