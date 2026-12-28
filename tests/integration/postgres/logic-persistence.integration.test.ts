import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { assertDedicatedIntegrationDatabaseUrl } from "../../../src/lib/db/integration-test-database";
import { acquireIndexingWorkerLock, type HeldIndexingWorkerLock } from "../../../src/lib/indexing/worker-lock";
import { claimNextQueuedLogicRun, completeLogicRun, createLogicRun, failLogicRun, getLogicManifest, getLogicSource,
  getPublishedLogicRun, logicAttempt, persistLogicBatch, reconcileSuccessfulLogicSnapshots, recoverInterruptedLogicRun, retryFailedLogicRun, startLogicRun, readLogicStatus, readPublishedLogicFile,
  type LogicRun } from "../../../src/lib/logic/persistence";
import { fileIdentity, jsonBytes, type LogicFileInput } from "../../../src/lib/logic/persistence-validation";
import { extractTypeScriptLogic } from "../../../src/lib/logic/typescript-extractor";
import { extractJavaLogic, normalizeJavaCfgResult } from "../../../src/lib/logic/java-extractor";
import { extractSpringEvidence, normalizeSpringEvidence } from "../../../src/lib/logic/java-spring";
import { parseJavaRaw } from "../../../src/lib/logic/java-parser-client.cjs";
import { LOGIC_LIMITS } from "../../../src/lib/logic/contracts";
import { processClaimedLogicRun, type LogicWorkerDependencies } from "../../../src/lib/logic/worker";

const connectionString = assertDedicatedIntegrationDatabaseUrl(process.env.REPOCOMPASS_TEST_DATABASE_URL);
let pool: Pool | undefined;
let lock: HeldIndexingWorkerLock | undefined;
const repositories: string[] = [];
const db = () => { if (!pool) throw new Error("Test pool unavailable."); return pool; };
const session = () => { if (!lock) throw new Error("Test worker lock unavailable."); return lock.session; };

beforeAll(async () => {
  pool = new Pool({ connectionString, max: 3, connectionTimeoutMillis: 3_000 });
  const identity = await db().query<{ database: string; ready: boolean; restricted: boolean }>(`SELECT current_database() AS database,
    to_regclass('public.logic_published_runs') IS NOT NULL AS ready,
    NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS restricted FROM pg_roles WHERE rolname=current_user`);
  if (identity.rows[0]?.database !== "repocompass_test" || !identity.rows[0]?.ready || !identity.rows[0]?.restricted) throw new Error("Dedicated migrated restricted integration database required.");
});
beforeEach(async () => {
  const acquired = await acquireIndexingWorkerLock(db());
  if (acquired.kind !== "acquired") throw new Error("Dedicated integration worker lock unavailable.");
  lock = acquired.lock;
});
afterEach(async () => {
  try { await lock?.release(); }
  finally {
    lock = undefined;
    if (repositories.length) await db().query("DELETE FROM repositories WHERE id=ANY($1::uuid[])", [repositories.splice(0)]);
  }
});
afterAll(async () => { await pool?.end(); pool = undefined; });

async function snapshot(files: { path: string; source: string | null }[], status = "succeeded") {
  const repositoryId = randomUUID(), snapshotId = randomUUID();
  const suffix = repositoryId.replaceAll("-", "").slice(0, 12);
  await db().query("INSERT INTO repositories (id,github_repo_id,owner,name,canonical_full_name) VALUES ($1,$2,'logic-write',$3,$4)",
    [repositoryId, (Number.parseInt(suffix, 16) + 2_000_000_000_000_000).toString(), suffix, `logic-write/${suffix}`]);
  repositories.push(repositoryId);
  await db().query(`INSERT INTO indexing_jobs (id,repository_id,status,commit_sha,files_total,files_processed,started_at,finished_at)
    VALUES ($1,$2,$3,$4,$5,$5,now(),now())`, [snapshotId, repositoryId, status, "b".repeat(40), files.length]);
  for (const file of files) {
    const extension = file.path.slice(file.path.lastIndexOf("."));
    await db().query(`INSERT INTO repository_files (id,indexing_job_id,path,extension,file_type,language,size_bytes,content,content_sha256)
      VALUES ($1,$2,$3,$4,'source',$5,$6,$7,$8)`, [randomUUID(), snapshotId, file.path, extension,
      extension === ".java" ? "Java" : "TypeScript", file.source === null ? 1 : Buffer.byteLength(file.source), file.source,
      file.source === null ? null : createHash("sha256").update(file.source).digest("hex")]);
  }
  return { repositoryId, snapshotId };
}
function value<T>(result: { kind: "ok"; value: T } | { kind: string }): T {
  if (result.kind !== "ok" || !("value" in result)) throw new Error(`Expected ok result, received ${result.kind}.`);
  return result.value;
}
async function runFor(scope: Awaited<ReturnType<typeof snapshot>>, profile: "typescript" | "java" | "spring" = "typescript") {
  return value(await createLogicRun({ ...scope, profile }, session())).run;
}
async function start(run: LogicRun) { return value(await startLogicRun(logicAttempt(run), session())); }
async function inputs(run: LogicRun): Promise<LogicFileInput[]> {
  const manifest = value(await getLogicManifest(logicAttempt(run), session()));
  const result: LogicFileInput[] = [];
  for (const item of manifest) {
    const file = value(await getLogicSource(logicAttempt(run), item.fileId, session()));
    const base = { fileId: item.fileId, ordinal: item.ordinal, contentSha256: item.contentSha256 };
    if (file.source === null) { result.push({ ...base, kind: "skipped", reason: file.storedBytes === null ? "source_unavailable" : "resource_limit" }); continue; }
    const identity = fileIdentity(run, file);
    const cfg = file.language === "java" ? await extractJavaLogic(identity, file.source) : extractTypeScriptLogic(identity, file.source);
    const spring = run.springExtractorVersion && file.language === "java" ? await extractSpringEvidence(fileIdentity(run, file, true), file.source) : null;
    result.push({ ...base, kind: "extracted", cfg, spring });
  }
  return result;
}

describe("M13.2 session-bound logic persistence", () => {
  it("reads only an explicitly published scoped file and revalidates retained source and Spring evidence", async () => {
    const scope = await snapshot([{ path: "C.java", source: "class C { int f(){return 1;} }" }, { path: "a.ts", source: "//😀\nfunction a(){return 1;} function b(){return 2;}" }, { path: "z.ts", source: null }]);
    const run = await start(await runFor(scope, "spring"));
    const files = value(await getLogicManifest(logicAttempt(run), session()));
    const selected = { ...scope, runId: run.id, fileId: files[1].fileId };
    expect(await readPublishedLogicFile(selected, db())).toEqual({ kind: "not_found" });
    expect(value(await readLogicStatus(scope, db())).runs[0]).toMatchObject({ published: false, status: "running" });
    expect(await processClaimedLogicRun(run, session(), new AbortController().signal)).toBe("completed");
    expect(value(await readLogicStatus(scope, db())).runs[0]).toMatchObject({ published: true, supported: true, status: "partial" });
    expect(value(await readPublishedLogicFile(selected, db())).file.functions).toHaveLength(2);
    expect(value(await readPublishedLogicFile({ ...selected, fileId: files[0].fileId }, db())).file.springEvidence).not.toBeNull();
    expect(value(await readPublishedLogicFile({ ...selected, fileId: files[2].fileId }, db())).file.coverage).toBe("unsupported");
    expect(await readPublishedLogicFile({ ...selected, snapshotId: randomUUID() }, db())).toEqual({ kind: "not_found" });
    expect(await readPublishedLogicFile({ ...selected, repositoryId: randomUUID() }, db())).toEqual({ kind: "not_found" });
    expect(await readPublishedLogicFile({ ...selected, runId: randomUUID() }, db())).toEqual({ kind: "not_found" });
    await db().query("UPDATE repository_files SET content=$2 WHERE id=$1", [files[1].fileId, "tampered"]);
    expect(await readPublishedLogicFile(selected, db())).toEqual({ kind: "database_failure" });
  });
  it("creates an idempotent versioned run, publishes exact ordered CFGs and freezes terminal state", async () => {
    const scope = await snapshot([{ path: "src/z.ts", source: "function z(){return 2;}" }, { path: "src/a.ts", source: "\uFEFF//é😀\r\nfunction f(){return 1;}" }]);
    const queued = await runFor(scope);
    const repeated = value(await createLogicRun({ ...scope, profile: "typescript" }, session()));
    expect(repeated).toMatchObject({ created: false, run: { id: queued.id } });
    expect(value(await getPublishedLogicRun(scope, { pool: db() }))).toBeNull();
    const claimed = value(await claimNextQueuedLogicRun(session()));
    expect(claimed).toMatchObject({ id: queued.id, attemptCount: 1, filesTotal: 2 });
    expect(await claimNextQueuedLogicRun(session())).toEqual({ kind: "empty" });
    const manifest = value(await getLogicManifest(logicAttempt(claimed), session()));
    expect(manifest.map(file => file.relativePath)).toEqual(["src/a.ts", "src/z.ts"]);
    const batch = await inputs(claimed);
    expect(value(await persistLogicBatch(logicAttempt(claimed), batch, session()))).toMatchObject({ filesProcessed: 2, functionsTotal: 2 });
    const done = value(await completeLogicRun(logicAttempt(claimed), session()));
    expect(done.status).toBe("succeeded");
    expect(value(await getPublishedLogicRun({ ...scope, runId: done.id }, { pool: db() }))?.id).toBe(done.id);
    expect(await persistLogicBatch(logicAttempt(claimed), batch, session())).toEqual({ kind: "invalid_transition" });
    expect(await retryFailedLogicRun(logicAttempt(claimed), session())).toEqual({ kind: "invalid_transition" });
    expect(await failLogicRun(logicAttempt(claimed), "logic_timeout", session())).toEqual({ kind: "invalid_transition" });
  });

  it("rejects failed or foreign snapshots, malformed batches and rolls back all children and counters", async () => {
    const failed = await snapshot([{ path: "a.ts", source: "function bad(){}" }], "failed");
    expect(await createLogicRun({ ...failed, profile: "typescript" }, session())).toEqual({ kind: "snapshot_unavailable" });
    const scope = await snapshot([{ path: "a.ts", source: "function a(){}" }, { path: "b.ts", source: "function b(){}" }]);
    const run = await start(await runFor(scope));
    const attempt = logicAttempt(run);
    const batch = await inputs(run);
    const malformed = structuredClone(batch);
    if (malformed[1].kind === "extracted") {
      const cfg = malformed[1].cfg as ReturnType<typeof extractTypeScriptLogic>;
      cfg.functions[0].file.snapshotId = failed.snapshotId;
    }
    expect(await persistLogicBatch(attempt, malformed, session())).toEqual({ kind: "invalid_input" });
    const counts = await db().query(`SELECT files_processed,(SELECT count(*)::int FROM logic_file_results WHERE run_id=$1) AS files,
      (SELECT count(*)::int FROM logic_functions WHERE run_id=$1) AS functions FROM logic_runs WHERE id=$1`, [run.id]);
    expect(counts.rows).toEqual([{ files_processed: 0, files: 0, functions: 0 }]);
    expect(await persistLogicBatch(attempt, [batch[1]], session())).toEqual({ kind: "progress_conflict" });
    expect(await completeLogicRun(attempt, session())).toEqual({ kind: "progress_conflict" });
    expect(value(await getPublishedLogicRun({ ...scope, runId: run.id }, { pool: db() }))).toBeNull();
    expect(value(await persistLogicBatch(attempt, batch, session())).filesProcessed).toBe(2);
    const done = value(await completeLogicRun(attempt, session()));
    expect(done.status).toBe("succeeded");
    expect(value(await getPublishedLogicRun({ repositoryId: failed.repositoryId, snapshotId: scope.snapshotId, runId: done.id }, { pool: db() }))).toBeNull();
  });

  it("publishes partial explicit missing-file coverage, preserves previous results, and fences old attempts on retry", async () => {
    const scope = await snapshot([{ path: "a.ts", source: "function a(){}" }, { path: "b.ts", source: null }]);
    const first = await start(await runFor(scope));
    value(await persistLogicBatch(logicAttempt(first), await inputs(first), session()));
    const prior = value(await completeLogicRun(logicAttempt(first), session()));
    expect(prior).toMatchObject({ status: "partial", coverageReasons: ["source_unavailable"], functionsTotal: 1 });
    const next = await start(await runFor(scope, "java"));
    const attempt = logicAttempt(next), batch = await inputs(next);
    value(await persistLogicBatch(attempt, [batch[0]], session()));
    expect(value(await failLogicRun(attempt, "logic_timeout", session())).status).toBe("failed");
    expect(value(await getPublishedLogicRun(scope, { pool: db() }))?.id).toBe(prior.id);
    const requeued = value(await retryFailedLogicRun(attempt, session()));
    expect(requeued).toMatchObject({ status: "queued", filesProcessed: 0, resultBytes: 0, attemptCount: 1 });
    const retry = await start(requeued);
    expect(retry.attemptCount).toBe(2);
    expect(await persistLogicBatch(attempt, batch, session())).toEqual({ kind: "invalid_transition" });
    expect(await failLogicRun(attempt, "logic_timeout", session())).toEqual({ kind: "invalid_transition" });
    const recovered = value(await recoverInterruptedLogicRun(session()));
    expect(recovered).toMatchObject({ id: retry.id, status: "queued" });
    const third = await start(recovered!);
    expect(third.attemptCount).toBe(3);
    expect(value(await recoverInterruptedLogicRun(session()))).toMatchObject({ id: third.id, status: "failed", failureCode: "logic_interrupted" });
    expect(await retryFailedLogicRun(logicAttempt(third), session())).toEqual({ kind: "invalid_transition" });
    expect(value(await getPublishedLogicRun(scope, { pool: db() }))?.id).toBe(prior.id);
  });

  it("revalidates source-backed Java CFG and Spring evidence, and hides a tampered nested endpoint", async () => {
    const source = `import org.springframework.web.bind.annotation.RestController; import org.springframework.web.bind.annotation.GetMapping;
      @RestController class A { @GetMapping("/x") void f(){service.find();} }`;
    const scope = await snapshot([{ path: "A.java", source }]);
    const run = await start(await runFor(scope, "spring"));
    const attempt = logicAttempt(run), batch = await inputs(run);
    const invalid = structuredClone(batch);
    if (invalid[0].kind === "extracted") (invalid[0].spring as Awaited<ReturnType<typeof extractSpringEvidence>>).endpoints[0].path = "/forged";
    expect(await persistLogicBatch(attempt, invalid, session())).toEqual({ kind: "invalid_input" });
    value(await persistLogicBatch(attempt, batch, session()));
    // Prove finalization rereads actual JSONB structure instead of trusting run counters.
    await db().query("UPDATE logic_file_results SET spring_evidence=jsonb_set(spring_evidence,'{endpoints,0,path}',to_jsonb('/changed'::text)) WHERE run_id=$1", [run.id]);
    expect(await completeLogicRun(attempt, session())).toEqual({ kind: "invalid_input" });
    expect(value(await getPublishedLogicRun(scope, { pool: db() }))).toBeNull();
    await db().query("UPDATE logic_file_results SET spring_evidence=jsonb_set(spring_evidence,'{endpoints,0,path}',to_jsonb('/x'::text)) WHERE run_id=$1", [run.id]);
    expect(value(await completeLogicRun(attempt, session())).status).toBe("succeeded");
    expect(value(await getPublishedLogicRun(scope, { pool: db() }))?.id).toBe(run.id);
  });

  it("rejects stale source text and excess usage, and explicitly defers Spring when a CFG can be admitted", async () => {
    const scope = await snapshot([{ path: "a.ts", source: "function f(){return 1;}" }]);
    const run = await start(await runFor(scope));
    const attempt = logicAttempt(run), batch = await inputs(run);
    await db().query("UPDATE repository_files SET content=$2 WHERE id=$1", [batch[0].fileId, "function f(){return 2;}"]);
    expect(await persistLogicBatch(attempt, batch, session())).toEqual({ kind: "identity_conflict" });
    await db().query("UPDATE repository_files SET content=$2 WHERE id=$1", [batch[0].fileId, "function f(){return 1;}"]);
    const oversized = structuredClone(batch);
    if (oversized[0].kind === "extracted") (oversized[0].cfg as ReturnType<typeof extractTypeScriptLogic>).usage.elapsedMs = 2501;
    expect(await persistLogicBatch(attempt, oversized, session())).toEqual({ kind: "resource_limit" });
    value(await persistLogicBatch(attempt, batch, session()));
    expect(value(await completeLogicRun(attempt, session())).status).toBe("succeeded");

    const javaScope = await snapshot([{ path: "A.java", source: "class A { void f(){x();} }" }]);
    const java = await start(await runFor(javaScope, "spring"));
    const javaBatch = await inputs(java);
    if (javaBatch[0].kind === "extracted") javaBatch[0].spring = { kind: "skipped", reason: "resource_limit" };
    value(await persistLogicBatch(logicAttempt(java), javaBatch, session()));
    expect(value(await completeLogicRun(logicAttempt(java), session()))).toMatchObject({ status: "partial", coverageReasons: ["resource_limit"], functionsTotal: 1 });
  });

  it("publishes exact-ceiling Spring evidence through canonical JSONB storage and rejects overflow and tampering", async () => {
    const source = "class A { void a(){" + "a".repeat(61_765) + ".x();} void b(){int x=0; x++;} }";
    const scope = await snapshot([{ path: "A.java", source }]);
    const run = await start(await runFor(scope, "spring"));
    const attempt = logicAttempt(run);
    const [manifest] = value(await getLogicManifest(attempt, session()));
    const file = value(await getLogicSource(attempt, manifest.fileId, session()));
    const cfg = normalizeJavaCfgResult(await parseJavaRaw(source, { mode: "cfg" }), fileIdentity(run, file), source, 1);
    const spring = normalizeSpringEvidence(await parseJavaRaw(source, { mode: "spring" }), fileIdentity(run, file, true), source, 1);
    const input = { fileId: file.fileId, ordinal: file.ordinal, contentSha256: file.contentSha256, kind: "extracted" as const, cfg, spring };
    expect(spring.coverage).toBe("complete");
    expect(jsonBytes(spring)).toBe(LOGIC_LIMITS.responseBytesPerFunction);
    const overflow = { ...input, spring: { ...spring, usage: { ...spring.usage, elapsedMs: 10 } } };
    expect(await persistLogicBatch(attempt, [overflow], session())).toEqual({ kind: "resource_limit" });
    expect((await db().query("SELECT files_processed FROM logic_runs WHERE id=$1", [run.id])).rows[0].files_processed).toBe(0);
    expect(value(await persistLogicBatch(attempt, [input], session()))).toMatchObject({ filesProcessed: 1, astNodesVisited: 175, elapsedMs: 2 });
    const facts = (await db().query<{ bytes: number; evidence: unknown }>(`SELECT octet_length(spring_evidence::text) AS bytes,
      spring_evidence AS evidence FROM logic_file_results WHERE run_id=$1`, [run.id])).rows[0];
    expect(facts.bytes).toBeLessThanOrEqual(LOGIC_LIMITS.responseBytesPerFunction);
    const callOrdinal = spring.evidence.findIndex(item => item.kind === "call");
    const call = spring.evidence[callOrdinal];
    if (call?.kind !== "call" || call.receiverExpression === null) throw new Error("Missing receiver fixture.");
    const path = ["evidence", String(callOrdinal), "receiverExpression"];
    // Add ASCII bytes to cross the actual canonical JSONB payload cap by one.
    const canonicalOverflow = call.receiverExpression + "a".repeat(LOGIC_LIMITS.responseBytesPerFunction - facts.bytes + 1);
    await expect(db().query("UPDATE logic_file_results SET spring_evidence=jsonb_set(spring_evidence,$2::text[],to_jsonb($3::text)) WHERE run_id=$1",
      [run.id, path, canonicalOverflow])).rejects.toMatchObject({ code: "23514", constraint: "logic_file_results_spring_payload_check" });
    await db().query("UPDATE logic_file_results SET spring_evidence=jsonb_set(spring_evidence,$2::text[],to_jsonb($3::text)) WHERE run_id=$1",
      [run.id, path, "b" + call.receiverExpression.slice(1)]);
    expect(await completeLogicRun(attempt, session())).toEqual({ kind: "invalid_input" });
    expect(value(await getPublishedLogicRun(scope, { pool: db() }))).toBeNull();
    expect((await db().query("SELECT status FROM logic_runs WHERE id=$1", [run.id])).rows[0].status).toBe("running");
    await db().query("UPDATE logic_file_results SET spring_evidence=$2::jsonb WHERE run_id=$1", [run.id, JSON.stringify(facts.evidence)]);
    expect(value(await completeLogicRun(attempt, session()))).toMatchObject({ status: "succeeded", astNodesVisited: 175, elapsedMs: 2 });
    expect(value(await getPublishedLogicRun({ ...scope, runId: run.id }, { pool: db() }))?.id).toBe(run.id);
  });

  it("recovers a schema-valid unsupported running version without clearing history and allows another claim", async () => {
    const scope = await snapshot([{ path: "a.ts", source: "function f(){return 1;}" }]);
    const prior = await start(await runFor(scope));
    value(await persistLogicBatch(logicAttempt(prior), await inputs(prior), session()));
    value(await completeLogicRun(logicAttempt(prior), session()));
    const interrupted = await start(await runFor(scope, "java"));
    const attempt = logicAttempt(interrupted);
    value(await persistLogicBatch(attempt, await inputs(interrupted), session()));
    await db().query("UPDATE logic_runs SET pipeline_version=$2 WHERE id=$1", [interrupted.id, "repo-logic-m13.2-previous"]);
    const queued = await runFor(scope, "spring");
    expect(await claimNextQueuedLogicRun(session())).toEqual({ kind: "empty" });

    // Simulate loss at the pre-commit ownership check while retaining the real
    // connection for rollback. The terminal update must not escape the transaction.
    const held = session(); let checks = 0;
    const unstable = { client: held.client, assertHeld: async () => ++checks < 3 && await held.assertHeld() };
    expect(await recoverInterruptedLogicRun(unstable)).toEqual({ kind: "worker_lock_lost" });
    expect((await db().query("SELECT status FROM logic_runs WHERE id=$1", [interrupted.id])).rows[0].status).toBe("running");
    expect(await claimNextQueuedLogicRun(session())).toEqual({ kind: "empty" });

    expect(value(await recoverInterruptedLogicRun(session()))).toMatchObject({ id: interrupted.id, status: "failed", failureCode: "logic_unavailable", attemptCount: 1, filesProcessed: 1 });
    expect((await db().query("SELECT count(*)::int AS count FROM logic_file_results WHERE run_id=$1", [interrupted.id])).rows[0].count).toBe(1);
    expect(await retryFailedLogicRun(attempt, session())).toEqual({ kind: "identity_conflict" });
    expect(value(await getPublishedLogicRun({ ...scope, runId: prior.id }, { pool: db() }))?.id).toBe(prior.id);

    const stale = session();
    await lock?.release();
    lock = undefined;
    expect(await recoverInterruptedLogicRun(stale)).toEqual({ kind: "worker_lock_lost" });
    expect(await startLogicRun(logicAttempt(queued), stale)).toEqual({ kind: "worker_lock_lost" });
    const acquired = await acquireIndexingWorkerLock(db());
    if (acquired.kind !== "acquired") throw new Error("Dedicated integration worker lock unavailable.");
    lock = acquired.lock;
    expect(value(await claimNextQueuedLogicRun(session()))).toMatchObject({ id: queued.id, status: "running", attemptCount: 1 });
  });

  it("admits only successful snapshots and claims the configured profile for real JS/TS/Java worker publication", async () => {
    const unsuccessful = await snapshot([{ path: "bad.ts", source: "function bad(){}" }], "failed");
    const scope = await snapshot([{ path: "a.js", source: "function a(){return 1;}" },
      { path: "b.ts", source: "function b():number{return 2;}" }, { path: "C.java", source: "class C { int c(){return 3;} }" }]);
    const otherProfile = await runFor(scope, "typescript");
    expect(value(await reconcileSuccessfulLogicSnapshots("spring", session())).scheduled).toBe(1);
    expect(value(await reconcileSuccessfulLogicSnapshots("spring", session())).scheduled).toBe(0);
    const counts = await db().query("SELECT count(*)::int AS count FROM logic_runs WHERE snapshot_id=$1", [unsuccessful.snapshotId]);
    expect(counts.rows[0].count).toBe(0);
    const run = value(await claimNextQueuedLogicRun(session(), "spring"));
    expect(run.id).not.toBe(otherProfile.id);
    expect(run).toMatchObject({ snapshotId: scope.snapshotId, filesTotal: 3, attemptCount: 1 });
    expect(run.springExtractorVersion).not.toBeNull();
    expect(await processClaimedLogicRun(run, session(), new AbortController().signal)).toBe("completed");
    expect(value(await getPublishedLogicRun({ ...scope, runId: run.id }, { pool: db() }))).toMatchObject({ status: "succeeded", functionsTotal: 3, filesProcessed: 3 });
    const rows = (await db().query(`SELECT language,coverage,spring_coverage,function_count FROM logic_file_results
      WHERE run_id=$1 ORDER BY ordinal`, [run.id])).rows;
    expect(rows).toEqual([{ language: "java", coverage: "complete", spring_coverage: "complete", function_count: 1 },
      { language: "javascript", coverage: "complete", spring_coverage: null, function_count: 1 },
      { language: "typescript", coverage: "complete", spring_coverage: null, function_count: 1 }]);
    expect((await db().query("SELECT status FROM logic_runs WHERE id=$1", [otherProfile.id])).rows[0].status).toBe("queued");
  });

  it("publishes explicit unsupported, missing and oversized file outcomes without fetching excess source", async () => {
    const scope = await snapshot([{ path: "a.ts", source: "function a(){return 1;}" }, { path: "b.ts", source: "function broken( {" },
      { path: "c.ts", source: null }, { path: "d.java", source: "a".repeat(LOGIC_LIMITS.sourceBytesPerFile + 1) }]);
    const run = await start(await runFor(scope, "java"));
    expect(await processClaimedLogicRun(run, session(), new AbortController().signal)).toBe("completed");
    const published = value(await getPublishedLogicRun(scope, { pool: db() }));
    expect(published).toMatchObject({ status: "partial", filesProcessed: 4, functionsTotal: 1 });
    expect(published?.coverageReasons).toEqual(["resource_limit", "source_unavailable", "syntax_error"]);
    expect((await db().query("SELECT reasons,source_bytes FROM logic_file_results WHERE run_id=$1 ORDER BY ordinal", [run.id])).rows).toEqual([
      { reasons: [], source_bytes: Buffer.byteLength("function a(){return 1;}") },
      { reasons: ["syntax_error"], source_bytes: Buffer.byteLength("function broken( {") },
      { reasons: ["source_unavailable"], source_bytes: 0 }, { reasons: ["resource_limit"], source_bytes: 0 },
    ]);
  });

  it("cancels an unpublished worker attempt, preserves prior publication and resumes after a new lock session", async () => {
    const scope = await snapshot([{ path: "a.ts", source: "function a(){return 1;}" }, { path: "B.java", source: "class B { int b(){return 2;} }" }]);
    const prior = await start(await runFor(scope));
    expect(await processClaimedLogicRun(prior, session(), new AbortController().signal)).toBe("completed");
    const next = await start(await runFor(scope, "java"));
    const [oldFile] = value(await getLogicManifest(logicAttempt(next), session()));
    const controller = new AbortController();
    const deps: LogicWorkerDependencies = { manifest: getLogicManifest, source: getLogicSource, persist: persistLogicBatch, complete: completeLogicRun,
      fail: failLogicRun, retry: retryFailedLogicRun, typescript: extractTypeScriptLogic, spring: extractSpringEvidence,
      java: async (file, source, options) => { controller.abort(); return extractJavaLogic(file, source, options); } };
    expect(await processClaimedLogicRun(next, session(), controller.signal, deps)).toBe("interrupted");
    expect((await db().query("SELECT status FROM logic_runs WHERE id=$1", [next.id])).rows[0].status).toBe("running");
    expect(value(await getPublishedLogicRun(scope, { pool: db() }))?.id).toBe(prior.id);
    const stale = session();
    await lock?.release(); lock = undefined;
    expect(await processClaimedLogicRun(next, stale, new AbortController().signal)).toBe("worker_lock_lost");
    const acquired = await acquireIndexingWorkerLock(db());
    if (acquired.kind !== "acquired") throw new Error("Dedicated integration worker lock unavailable.");
    lock = acquired.lock;
    expect(value(await recoverInterruptedLogicRun(session()))).toMatchObject({ id: next.id, status: "queued", filesProcessed: 0, attemptCount: 1 });
    const resumed = value(await claimNextQueuedLogicRun(session(), "java"));
    expect(resumed).toMatchObject({ id: next.id, attemptCount: 2 });
    expect(await persistLogicBatch(logicAttempt(next), [{ kind: "skipped", reason: "resource_limit", fileId: oldFile.fileId,
      ordinal: oldFile.ordinal, contentSha256: oldFile.contentSha256 }], session())).toEqual({ kind: "invalid_transition" });
    expect(await processClaimedLogicRun(resumed, session(), new AbortController().signal)).toBe("completed");
    expect(value(await getPublishedLogicRun({ ...scope, runId: prior.id }, { pool: db() }))?.id).toBe(prior.id);
    expect(value(await getPublishedLogicRun({ ...scope, runId: resumed.id }, { pool: db() }))).toMatchObject({ status: "succeeded", functionsTotal: 2 });
  });
});
