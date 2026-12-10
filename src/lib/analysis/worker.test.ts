import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import parserCore from "./typescript-parser-core.cjs";
import { ANALYSIS_WORKER_LIMITS, processClaimedAnalysisRun, type AnalysisWorkerDependencies, type SnapshotSourceRecord } from "./worker";
import type { ClaimedAnalysisRun } from "./persistence";
import { analyzeSnapshotFiles } from "./repository-analysis";
import type { RepositoryParser } from "./types";

const repositoryId = "e7c3f202-566b-4f6d-a360-e452ea408862";
const snapshotId = "9be2fc31-3bf1-4333-9b8f-1b343b9c21e3";
const fileAId = "a9e6247a-83de-46cf-bd2f-c3b6c5622340";
const fileBId = "b9e6247a-83de-46cf-bd2f-c3b6c5622341";
const pythonId = "c9e6247a-83de-46cf-bd2f-c3b6c5622342";

function run(filesTotal: number): ClaimedAnalysisRun {
  return { id: "d9e6247a-83de-46cf-bd2f-c3b6c5622343", repositoryId, snapshotId, pipelineVersion: "repo-analysis-m6.4.0", parserVersion: "typescript-5.9.3", status: "running", attemptCount: 1, filesTotal, filesProcessed: 0, filesAnalyzed: 0, filesSkipped: 0, symbolsTotal: 0, referencesTotal: 0, coverageComplete: false, coverageReasons: [], coverageReport: null, failureCode: null };
}

function harness(rows: SnapshotSourceRecord[], contents: Record<string, string>, overrides: Partial<AnalysisWorkerDependencies> = {}) {
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes("id = ANY")) {
      const ids = values?.[2] as string[];
      return { rows: ids.filter((id) => contents[id] !== undefined).map((id) => ({
        id,
        path: rows.find((row) => row.fileId === id)?.path,
        content: contents[id],
        sizeBytes: rows.find((row) => row.fileId === id)?.sizeBytes,
      })) };
    }
    if (sql.includes('AS "hasContent"')) return { rows: rows.map((row) => ({ ...row, sizeBytes: row.sizeBytes.toString() })) };
    if (sql.includes("FROM repository_files AS file")) return { rows };
    throw new Error(`Unexpected query: ${sql}`);
  });
  const client = { query, release: vi.fn() } as never;
  const session = { client, assertHeld: vi.fn(async () => true) };
  const batches: import("./persistence").AnalysisFileInput[][] = [];
  const completed = vi.fn(async (_id, coverage) => ({ kind: "ok" as const, value: coverage }));
  const failed = vi.fn(async () => ({ kind: "ok" as const, value: null }));
  const retry = vi.fn(async () => ({ kind: "invalid_transition" as const }));
  const fakeParser: RepositoryParser = { parse: async ({ fileName, sourceText }) => parserCore.parseSource(fileName, sourceText) };
  const dependencies: AnalysisWorkerDependencies = {
    createParser: () => ({ ...fakeParser, dispose: vi.fn(async () => undefined) }),
    analyze: overrides.analyze ?? analyzeSnapshotFiles,
    persistBatch: vi.fn(async (_id, files) => { batches.push([...files]); return { kind: "ok" as const, value: { filesProcessed: files.length, filesAnalyzed: 0, filesSkipped: 0, symbolsInserted: 0, referencesInserted: 0 } }; }),
    complete: completed,
    fail: failed,
    retry,
    ...overrides,
  };
  return { session, query, batches, completed, failed, retry, dependencies };
}

const baseRows: SnapshotSourceRecord[] = [
  { fileId: fileAId, path: "src/a.ts", language: "TypeScript", sizeBytes: BigInt(Buffer.byteLength('import { b } from "./b"; export const a = b;')), hasContent: true },
  { fileId: fileBId, path: "src/b.ts", language: "TypeScript", sizeBytes: BigInt(Buffer.byteLength("export const b = 1;")), hasContent: true },
  { fileId: pythonId, path: "tools/task.py", language: "Python", sizeBytes: BigInt(10), hasContent: true },
];
const baseContents = {
  [fileAId]: 'import { b } from "./b"; export const a = b;',
  [fileBId]: "export const b = 1;",
};

describe("analysis worker pipeline", () => {
  it("analyzes only the pinned successful snapshot and persists resolved references in bounded batches", async () => {
    const mock = harness(baseRows, baseContents);
    const result = await processClaimedAnalysisRun(run(3), mock.session, new AbortController().signal, mock.dependencies);
    expect(result).toBe("completed");
    expect(mock.query.mock.calls[0][1]).toEqual([snapshotId, repositoryId, ANALYSIS_WORKER_LIMITS.manifestFiles + 1]);
    expect(mock.query.mock.calls[1][1]?.[0]).toBe(snapshotId);
    expect(mock.query.mock.calls[1][1]?.[2]).toEqual([fileAId, fileBId]);
    const outcomes = mock.batches.flat();
    expect(outcomes).toHaveLength(3);
    expect(outcomes.find((file) => file.fileId === pythonId)).toMatchObject({ outcome: "skipped", reason: "unsupported_language" });
    expect(outcomes.find((file) => file.fileId === fileAId)).toMatchObject({ outcome: "parsed", references: [{ targetFileId: fileBId, resolution: { status: "internal", targetPath: "src/b.ts" } }] });
    expect(mock.completed).toHaveBeenCalledOnce();
    expect(mock.completed.mock.calls[0][1]).toMatchObject({ totalFiles: 3, analyzedFiles: 2, skippedFileCount: 1 });
    expect(mock.failed).not.toHaveBeenCalled();
  });

  it("normalizes exact decimal-string BIGINT sizes returned by node-postgres", async () => {
    const mock = harness(baseRows.slice(0, 2), baseContents);
    expect(await processClaimedAnalysisRun(run(2), mock.session, new AbortController().signal, mock.dependencies)).toBe("completed");
    expect(mock.query.mock.calls[0][0]).toContain('size_bytes::text AS "sizeBytes"');
    expect(mock.batches.flat().every((file) => file.outcome === "parsed")).toBe(true);
    expect(mock.failed).not.toHaveBeenCalled();
  });

  it("publishes an empty successful snapshot with complete zero-file coverage", async () => {
    const mock = harness([], {});
    expect(await processClaimedAnalysisRun(run(0), mock.session, new AbortController().signal, mock.dependencies)).toBe("completed");
    expect(mock.batches).toHaveLength(0);
    expect(mock.completed.mock.calls[0][1]).toMatchObject({ totalFiles: 0, analyzedFiles: 0, skippedFileCount: 0, complete: true });
  });

  it("accounts for missing stored content and malformed size metadata as skipped coverage", async () => {
    const unavailable = { ...baseRows[0], hasContent: false };
    const wrongSize = { ...baseRows[1], sizeBytes: baseRows[1].sizeBytes + BigInt(1) };
    const mock = harness([unavailable, wrongSize], baseContents);
    expect(await processClaimedAnalysisRun(run(2), mock.session, new AbortController().signal, mock.dependencies)).toBe("completed");
    const outcomes = mock.batches.flat();
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ fileId: fileAId, outcome: "skipped", reason: "analysis_content_unavailable" }),
      expect.objectContaining({ fileId: fileBId, outcome: "skipped", reason: "analysis_content_unavailable" }),
    ]));
    expect(mock.completed.mock.calls[0][1]).toMatchObject({ complete: false, skippedFileCount: 2 });
  });

  it("enforces the whole-run source-file cap and persists explicit outcomes for every remaining file", async () => {
    const rows: SnapshotSourceRecord[] = Array.from({ length: ANALYSIS_WORKER_LIMITS.sourceFiles + 1 }, (_, index) => ({
      fileId: randomUUID(), path: `src/file-${String(index).padStart(3, "0")}.ts`, language: "TypeScript", sizeBytes: BigInt(0), hasContent: true,
    }));
    const contents = Object.fromEntries(rows.map((row) => [row.fileId, ""]));
    const mock = harness(rows, contents);
    expect(await processClaimedAnalysisRun(run(rows.length), mock.session, new AbortController().signal, mock.dependencies)).toBe("completed");
    const outcomes = mock.batches.flat();
    expect(outcomes).toHaveLength(rows.length);
    expect(outcomes.filter((file) => file.outcome === "skipped" && file.reason === "analysis_file_limit")).toHaveLength(1);
    expect(mock.batches.every((batch) => batch.length <= ANALYSIS_WORKER_LIMITS.persistenceBatchFiles)).toBe(true);
    expect(mock.completed.mock.calls[0][1]).toMatchObject({ totalFiles: rows.length, skippedFileCount: 1 });
  });

  it("never writes after ownership is lost before a persistence batch", async () => {
    const mock = harness(baseRows.slice(0, 2), baseContents);
    mock.session.assertHeld.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await processClaimedAnalysisRun(run(2), mock.session, new AbortController().signal, mock.dependencies)).toBe("worker_lock_lost");
    expect(mock.batches).toHaveLength(0);
    expect(mock.completed).not.toHaveBeenCalled();
    expect(mock.failed).not.toHaveBeenCalled();
  });

  it("cancels parser work and leaves the run for lock-authorized recovery", async () => {
    const controller = new AbortController();
    controller.abort();
    const dispose = vi.fn(async () => undefined);
    const mock = harness(baseRows.slice(0, 2), baseContents, { createParser: () => ({ parse: vi.fn(), dispose }) });
    expect(await processClaimedAnalysisRun(run(2), mock.session, controller.signal, mock.dependencies)).toBe("interrupted");
    expect(dispose).toHaveBeenCalledOnce();
    expect(mock.failed).not.toHaveBeenCalled();
    expect(mock.batches).toHaveLength(0);
  });
});
