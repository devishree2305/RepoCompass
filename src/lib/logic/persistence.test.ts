import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AcquiredWorkerLockSession } from "../indexing/lifecycle";
import { claimNextQueuedLogicRun, completeLogicRun, failLogicRun, getPublishedLogicRun, logicAttempt, persistLogicBatch,
  recoverInterruptedLogicRun, retryFailedLogicRun, type LogicRun } from "./persistence";
import { fileIdentity, jsonBytes, logicVersions, validateFileInput, LogicBudgetExceeded, type FileSource, type ManifestFile,
  type LogicFileInput } from "./persistence-validation";
import { extractTypeScriptLogic } from "./typescript-extractor";
import { normalizeJavaCfgResult } from "./java-extractor";
import { parseJavaRaw } from "./java-parser-client.cjs";
import { normalizeSpringEvidence } from "./java-spring";
import { LOGIC_LIMITS } from "./contracts";

function fixture() {
  const run: LogicRun = { id: randomUUID(), repositoryId: randomUUID(), snapshotId: randomUUID(), ...logicVersions("typescript"),
    status: "running", attemptCount: 1, eligibleFilesTotal: 1, filesTotal: 1, filesProcessed: 0, functionsTotal: 0,
    sourceBytes: 0, astNodesVisited: 0, resultBytes: 0, elapsedMs: 0, coverageReasons: [], failureCode: null };
  const query = vi.fn(async (sql: string) => {
    if (sql.startsWith("SELECT")) return { rows: [run] };
    if (sql.startsWith("UPDATE")) return { rows: [{ ...run, status: "failed", failureCode: "logic_timeout" }] };
    return { rows: [] };
  });
  const assertHeld = vi.fn(async () => true);
  const session = { client: { query }, assertHeld } as unknown as AcquiredWorkerLockSession;
  return { run, query, assertHeld, session };
}

async function springBoundaryFixture() {
  const { run } = fixture();
  Object.assign(run, logicVersions("spring"));
  const source = "class A { void a(){" + "a".repeat(61_765) + ".x();} void b(){int x=0; x++;} }";
  const file: FileSource = { fileId: randomUUID(), ordinal: 0, relativePath: "A.java", language: "java",
    contentSha256: createHash("sha256").update(source).digest("hex"), storedBytes: Buffer.byteLength(source), source };
  // Real WASM spans and AST observations. Use a fixed synthetic elapsed observation
  // for each mode so the response is exactly at the reproducible byte ceiling.
  const spring = normalizeSpringEvidence(await parseJavaRaw(source, { mode: "spring" }), fileIdentity(run, file, true), source, 1);
  const cfg = normalizeJavaCfgResult(await parseJavaRaw(source, { mode: "cfg" }), fileIdentity(run, file), source, 1);
  const input = { fileId: file.fileId, ordinal: file.ordinal, contentSha256: file.contentSha256, kind: "extracted" as const, cfg, spring };
  const accepted = validateFileInput(input, file, run);
  Object.assign(run, { filesProcessed: 1, sourceBytes: accepted.usage.sourceBytes, astNodesVisited: accepted.usage.astNodesVisited,
    elapsedMs: accepted.usage.elapsedMs, functionsTotal: accepted.usage.functions, resultBytes: accepted.resultBytes });
  const stored = { id: randomUUID(), fileId: file.fileId, ordinal: file.ordinal, language: file.language, contentSha256: file.contentSha256,
    coverage: accepted.coverage, reasons: accepted.reasons, functionCount: accepted.functions.length, sourceBytes: run.sourceBytes,
    astNodesVisited: run.astNodesVisited, elapsedMs: run.elapsedMs, diagnostics: accepted.diagnostics, springCoverage: accepted.springCoverage,
    springReasons: accepted.springReasons, springEvidence: structuredClone(accepted.springEvidence!) };
  const rows = accepted.functions.map((fn, ordinal) => ({ functionKey: fn.definition.id, name: fn.definition.name,
    coverage: fn.coverage, reasons: fn.reasons, ordinal, declaration: fn.definition.declaration, body: fn.definition.body, graph: fn.graph }));
  const query = vi.fn(async (sql: string, args?: unknown[]) => {
    if (sql.includes("FROM logic_runs WHERE") && sql.includes("FOR UPDATE")) return { rows: [run] };
    if (sql.includes("FROM indexing_jobs")) return { rows: [{ status: "succeeded" }] };
    if (sql.includes('AS "within"')) return { rows: [{ within: true }] };
    if (sql.includes("row_number() OVER")) return { rows: [{ ...file, eligible: 1 }] };
    if (sql.includes("FROM repository_files WHERE id=")) return { rows: [file] };
    if (sql.includes("FROM logic_file_results WHERE") && sql.includes("ORDER BY ordinal")) return { rows: [stored] };
    if (sql.includes("FROM logic_functions WHERE") && sql.includes("ORDER BY ordinal")) return { rows };
    if (sql.startsWith("UPDATE logic_runs SET status=")) return { rows: [{ ...run, status: args?.[3] }] };
    if (sql.includes("FROM logic_published_runs")) return { rows: [{ id: run.id }] };
    return { rows: [] };
  });
  const session = { client: { query }, assertHeld: async () => true } as unknown as AcquiredWorkerLockSession;
  return { run, file, input, accepted, stored, query, session };
}

describe("logic persistence transactions and scoped reads", () => {
  it("commits an attempt-bound failure on the exact held session", async () => {
    const f = fixture();
    expect(await failLogicRun(logicAttempt(f.run), "logic_timeout", f.session)).toMatchObject({ kind: "ok", value: { status: "failed" } });
    expect(f.assertHeld).toHaveBeenCalledTimes(3);
    expect(f.query.mock.calls.map(c => c[0])).toEqual(["BEGIN", expect.stringContaining("FOR UPDATE"), expect.stringContaining("attempt_count=$5"), "COMMIT"]);
  });

  it("rolls back when the lock is lost before commit and rejects a stale attempt without updating", async () => {
    const f = fixture();
    f.assertHeld.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await failLogicRun(logicAttempt(f.run), "logic_timeout", f.session)).toEqual({ kind: "worker_lock_lost" });
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
    expect(f.query.mock.calls.some(call => call[0] === "COMMIT")).toBe(false);
    const stale = fixture();
    expect(await failLogicRun({ ...logicAttempt(stale.run), attemptCount: 2 }, "logic_timeout", stale.session)).toEqual({ kind: "invalid_transition" });
    expect(stale.query.mock.calls.some(call => call[0].startsWith("UPDATE"))).toBe(false);
  });

  it("rejects a missing lock before any query and fences an uncertain commit", async () => {
    const f = fixture(); f.assertHeld.mockResolvedValueOnce(false);
    expect(await failLogicRun(logicAttempt(f.run), "logic_timeout", f.session)).toEqual({ kind: "worker_lock_lost" });
    expect(f.query).not.toHaveBeenCalled();
    const broken = fixture();
    const release = vi.fn();
    Object.assign(broken.session.client, { release });
    broken.query.mockImplementation(async sql => {
      if (sql === "COMMIT") throw new Error("connection lost");
      if (sql.startsWith("SELECT")) return { rows: [broken.run] };
      if (sql.startsWith("UPDATE")) return { rows: [{ ...broken.run, status: "failed", failureCode: "logic_timeout" }] };
      return { rows: [] };
    });
    expect(await failLogicRun(logicAttempt(broken.run), "logic_timeout", broken.session)).toEqual({ kind: "database_failure" });
    expect(release).toHaveBeenCalledWith(true);
    expect(await failLogicRun(logicAttempt(broken.run), "logic_timeout", broken.session)).toEqual({ kind: "worker_lock_lost" });
  });

  it("selects only supported published versions within bound repository/snapshot/run parameters", async () => {
    const { run } = fixture();
    const published = { ...run, status: "succeeded" };
    const query = vi.fn(async () => ({ rows: [published] }));
    const pool = { query } as unknown as NonNullable<Parameters<typeof getPublishedLogicRun>[1]>["pool"];
    expect(await getPublishedLogicRun({ repositoryId: run.repositoryId, snapshotId: run.snapshotId, runId: run.id }, { pool })).toEqual({ kind: "ok", value: published });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("FROM logic_published_runs"), expect.arrayContaining([run.repositoryId, run.snapshotId, run.id]));
    expect(await getPublishedLogicRun({ repositoryId: "invalid", snapshotId: run.snapshotId }, { pool })).toEqual({ kind: "invalid_input" });
  });

  it("rolls back the first inserted file when a later candidate has forged scope", async () => {
    const f = fixture(); f.run.filesTotal = f.run.eligibleFilesTotal = 2;
    const source = "function f(){return 1;}";
    const hash = createHash("sha256").update(source).digest("hex");
    const files: ManifestFile[] = [0, 1].map(ordinal => ({ fileId: randomUUID(), ordinal, relativePath: `${ordinal}.ts`, language: "typescript",
      contentSha256: hash, storedBytes: Buffer.byteLength(source) }));
    const batch = files.map(file => ({ fileId: file.fileId, ordinal: file.ordinal, contentSha256: hash, kind: "extracted" as const,
      cfg: extractTypeScriptLogic(fileIdentity(f.run, file), source), spring: null }));
    batch[1].cfg.functions[0].file.snapshotId = randomUUID();
    const query = vi.fn(async (sql: string, args?: unknown[]) => {
      if (sql.includes("FROM logic_runs WHERE") && sql.includes("FOR UPDATE")) return { rows: [f.run] };
      if (sql.includes("SELECT status FROM indexing_jobs")) return { rows: [{ status: "succeeded" }] };
      if (sql.includes('AS "within"')) return { rows: [{ within: true }] };
      if (sql.includes("row_number() OVER")) return { rows: files.map(file => ({ ...file, eligible: 2 })) };
      if (sql.includes("FROM repository_files WHERE id=")) {
        const file = files.find(item => item.fileId === args?.[0])!;
        return { rows: [{ relativePath: file.relativePath, contentSha256: hash, storedBytes: file.storedBytes, source }] };
      }
      return { rows: [] };
    });
    const session = { client: { query }, assertHeld: async () => true } as unknown as AcquiredWorkerLockSession;
    expect(await persistLogicBatch(logicAttempt(f.run), batch as LogicFileInput[], session)).toEqual({ kind: "invalid_input" });
    expect(query.mock.calls.filter(call => call[0].startsWith("INSERT INTO logic_file_results"))).toHaveLength(1);
    expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
    expect(query.mock.calls.some(call => call[0].startsWith("UPDATE logic_runs"))).toBe(false);
  });

  it("publishes an admitted 65536-byte Spring response without reconstructing per-mode measurements", async () => {
    const f = await springBoundaryFixture();
    expect(f.input.spring.coverage).toBe("complete");
    expect(jsonBytes(f.input.spring)).toBe(LOGIC_LIMITS.responseBytesPerFunction);
    expect(f.accepted.usage).toEqual({ sourceBytes: 61_816, astNodesVisited: 175, functions: 2, elapsedMs: 2 });
    const formerResponse = { ...f.input.spring, usage: { ...f.input.spring.usage, astNodesVisited: f.run.astNodesVisited, elapsedMs: 0 } };
    expect(jsonBytes(formerResponse)).toBe(LOGIC_LIMITS.responseBytesPerFunction + 1);
    expect(await completeLogicRun(logicAttempt(f.run), f.session)).toMatchObject({ kind: "ok", value: { status: "succeeded", astNodesVisited: 175, elapsedMs: 2 } });
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("COMMIT");
    expect(f.query.mock.calls.some(call => call[0].includes("FROM logic_published_runs"))).toBe(true);
  });

  it("retains ingress response ceilings and rejects oversized or tampered stored Spring evidence before publication", async () => {
    const f = await springBoundaryFixture();
    const overflow = { ...f.input, spring: { ...f.input.spring, usage: { ...f.input.spring.usage, elapsedMs: 10 } } };
    expect(jsonBytes(overflow.spring)).toBe(LOGIC_LIMITS.responseBytesPerFunction + 1);
    expect(() => validateFileInput(overflow, f.file, f.run)).toThrow(LogicBudgetExceeded);
    expect(() => validateFileInput({ ...f.input, kind: "stored" } as unknown as LogicFileInput, f.file, f.run)).toThrow();
    const call = f.stored.springEvidence.evidence.find(item => item.kind === "call")!;
    if (call.kind !== "call" || call.receiverExpression === null) throw new Error("Missing receiver fixture");
    const receiver = call.receiverExpression;
    call.receiverExpression = "b".repeat(LOGIC_LIMITS.responseBytesPerFunction + 1);
    expect(await completeLogicRun(logicAttempt(f.run), f.session)).toEqual({ kind: "resource_limit" });
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
    call.receiverExpression = "b" + receiver.slice(1);
    expect(await completeLogicRun(logicAttempt(f.run), f.session)).toEqual({ kind: "invalid_input" });
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
    expect(f.query.mock.calls.some(call => call[0].startsWith("UPDATE logic_runs SET status="))).toBe(false);
    call.receiverExpression = receiver;
    expect(await completeLogicRun(logicAttempt(f.run), f.session)).toMatchObject({ kind: "ok", value: { status: "succeeded" } });
  });

  it("terminally fails an unsupported interrupted version and permits a subsequent supported claim", async () => {
    const f = fixture();
    const unsupported = { ...f.run, pipelineVersion: "repo-logic-m13.2-previous" };
    let old = unsupported;
    const queued: LogicRun = { ...f.run, id: randomUUID(), status: "queued", attemptCount: 0, eligibleFilesTotal: 0, filesTotal: 0 };
    const query = vi.fn(async (sql: string, args?: unknown[]) => {
      if (sql.includes("FROM logic_runs run JOIN")) return { rows: old.status === "running" ? [] : [queued] };
      if (sql.includes("FROM logic_runs WHERE") && sql.includes("FOR UPDATE")) return { rows: [old] };
      if (sql.startsWith("UPDATE logic_runs SET status='failed'")) {
        old = { ...old, status: "failed", failureCode: args?.[3] as string };
        return { rows: [old] };
      }
      if (sql.includes("FROM indexing_jobs")) return { rows: [{ status: "succeeded" }] };
      if (sql.includes("row_number() OVER")) return { rows: [] };
      if (sql.includes("AS present")) return { rows: [{ present: false }] };
      if (sql.startsWith("UPDATE logic_runs SET status='running'")) return { rows: [{ ...queued, status: "running", attemptCount: 1 }] };
      return { rows: [] };
    });
    const session = { client: { query }, assertHeld: async () => true } as unknown as AcquiredWorkerLockSession;
    expect(await claimNextQueuedLogicRun(session)).toEqual({ kind: "empty" });
    query.mockClear();
    expect(await recoverInterruptedLogicRun(session)).toMatchObject({ kind: "ok", value: { id: old.id, status: "failed", failureCode: "logic_unavailable", attemptCount: 1 } });
    expect(query.mock.calls.map(call => call[0])).toEqual(["BEGIN", expect.stringContaining("status='running' FOR UPDATE"),
      expect.stringContaining("WHERE id=$1 AND repository_id=$2 AND snapshot_id=$3 AND status='running' AND attempt_count=$5"), "COMMIT"]);
    expect(query.mock.calls[2][1]).toEqual([old.id, old.repositoryId, old.snapshotId, "logic_unavailable", 1]);
    expect(await retryFailedLogicRun(logicAttempt(old), session)).toEqual({ kind: "identity_conflict" });
    expect(await claimNextQueuedLogicRun(session)).toMatchObject({ kind: "ok", value: { id: queued.id, status: "running", attemptCount: 1 } });
    expect(query.mock.calls.some(call => call[0].startsWith("DELETE"))).toBe(false);
  });

  it("rolls back unsupported-version recovery on lock loss and rejects a stale session", async () => {
    const f = fixture();
    f.run.pipelineVersion = "repo-logic-m13.2-previous";
    f.assertHeld.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await recoverInterruptedLogicRun(f.session)).toEqual({ kind: "worker_lock_lost" });
    expect(f.query.mock.calls.some(call => call[0].startsWith("UPDATE logic_runs SET status='failed'"))).toBe(true);
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
    expect(f.query.mock.calls.some(call => call[0] === "COMMIT")).toBe(false);
    f.query.mockClear();
    f.assertHeld.mockResolvedValue(false);
    expect(await recoverInterruptedLogicRun(f.session)).toEqual({ kind: "worker_lock_lost" });
    expect(f.query).not.toHaveBeenCalled();
  });

  it("rejects concurrent use of the lock client during recovery and fences a failed rollback", async () => {
    const f = fixture();
    f.run.pipelineVersion = "repo-logic-m13.2-previous";
    let resume!: (held: boolean) => void;
    f.assertHeld.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    const recovery = recoverInterruptedLogicRun(f.session);
    expect(await recoverInterruptedLogicRun(f.session)).toEqual({ kind: "busy" });
    resume(true);
    expect(await recovery).toMatchObject({ kind: "ok", value: { status: "failed" } });

    const broken = fixture();
    broken.run.pipelineVersion = "repo-logic-m13.2-previous";
    const release = vi.fn();
    Object.assign(broken.session.client, { release });
    broken.assertHeld.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    broken.query.mockImplementation(async sql => {
      if (sql === "ROLLBACK") throw new Error("connection lost");
      if (sql.startsWith("SELECT")) return { rows: [broken.run] };
      if (sql.startsWith("UPDATE")) return { rows: [{ ...broken.run, status: "failed", failureCode: "logic_unavailable" }] };
      return { rows: [] };
    });
    expect(await recoverInterruptedLogicRun(broken.session)).toEqual({ kind: "database_failure" });
    expect(release).toHaveBeenCalledWith(true);
    expect(await recoverInterruptedLogicRun(broken.session)).toEqual({ kind: "worker_lock_lost" });
  });
});
