import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AcquiredWorkerLockSession } from "../indexing/lifecycle";
import { failLogicRun, getPublishedLogicRun, logicAttempt, persistLogicBatch, type LogicRun } from "./persistence";
import { fileIdentity, logicVersions, type ManifestFile, type LogicFileInput } from "./persistence-validation";
import { extractTypeScriptLogic } from "./typescript-extractor";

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
});
