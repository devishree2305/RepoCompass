import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ANALYSIS_READ_LIMITS, decodeAnalysisCursor, encodeAnalysisCursor, getAnalysisStatus, getAnalysisSymbols, getDependencyGraph, getFileDependencies } from "./read-api";
import { parseDependencyQuery, parseGraphQuery, parseStatusQuery, parseSymbolQuery } from "./read-api-params";
import { buildDependencyGraph } from "./dependency-graph";
import parserCore from "./typescript-parser-core.cjs";

const repositoryId = randomUUID(), snapshotId = randomUUID(), analysisRunId = randomUUID(), fileId = randomUUID();
const scope = { repositoryId, snapshotId, analysisRunId };
function pool(...rows: unknown[][]) {
  const query = vi.fn(async () => ({ rows: rows.shift() ?? [] }));
  return { query } as never;
}

describe("analysis read API validation", () => {
  it("requires exactly one successful snapshot for status and rejects unexpected or duplicate query keys", () => {
    expect(parseStatusQuery(new URLSearchParams(`snapshotId=${snapshotId}`))).toEqual({ ok: true, value: { snapshotId } });
    expect(parseStatusQuery(new URLSearchParams(`snapshotId=${snapshotId}&snapshotId=${snapshotId}`)).ok).toBe(false);
    expect(parseStatusQuery(new URLSearchParams(`snapshotId=${snapshotId}&debug=1`)).ok).toBe(false);
  });
  it("validates symbol, dependency and graph parameters and binds cursors to full scope", () => {
    expect(parseSymbolQuery(new URLSearchParams(`snapshotId=${snapshotId}&analysisRunId=${analysisRunId}&limit=50&fileId=${fileId}`), repositoryId).ok).toBe(true);
    expect(parseSymbolQuery(new URLSearchParams(`snapshotId=${snapshotId}&analysisRunId=${analysisRunId}&limit=51`), repositoryId).ok).toBe(false);
    expect(parseDependencyQuery(new URLSearchParams(`snapshotId=${snapshotId}&analysisRunId=${analysisRunId}&direction=incoming`), repositoryId, fileId).ok).toBe(true);
    expect(parseDependencyQuery(new URLSearchParams(`snapshotId=${snapshotId}&analysisRunId=${analysisRunId}&direction=sideways`), repositoryId, fileId).ok).toBe(false);
    expect(parseGraphQuery(new URLSearchParams(`snapshotId=${snapshotId}&analysisRunId=${analysisRunId}&nodeLimit=500&edgeLimit=2000`), repositoryId).ok).toBe(true);
    expect(parseGraphQuery(new URLSearchParams(`snapshotId=${snapshotId}&analysisRunId=${analysisRunId}&nodeLimit=501`), repositoryId).ok).toBe(false);
    const cursor = encodeAnalysisCursor({ ...scope, filter: "", key: ["src/a.ts", "1", fileId, "0"] });
    expect(decodeAnalysisCursor(cursor, { ...scope, filter: "" })).not.toBeNull();
    expect(decodeAnalysisCursor(cursor, { ...scope, snapshotId: randomUUID(), filter: "" })).toBeNull();
    const changedFilter = encodeAnalysisCursor({ ...scope, filter: fileId, key: ["src/a.ts", "1", fileId, "0"] });
    expect(parseSymbolQuery(new URLSearchParams(`snapshotId=${snapshotId}&analysisRunId=${analysisRunId}&cursor=${changedFilter}`), repositoryId).ok).toBe(false);
  });
  it("round-trips a cursor for an accepted long multibyte path and rejects oversized tokens", () => {
    const path = `${Array.from({ length: 14 }, () => "漢".repeat(70)).join("/")}.ts`;
    expect(path.length).toBe(996);
    const cursor = encodeAnalysisCursor({ ...scope, filter: "", key: [path, "1", fileId, "0"] });
    expect(cursor.length).toBeGreaterThan(4_096);
    expect(parseSymbolQuery(new URLSearchParams({ snapshotId, analysisRunId, cursor }), repositoryId).ok).toBe(true);
    const oversized = "A".repeat(ANALYSIS_READ_LIMITS.maxCursorLength + 1);
    expect(parseSymbolQuery(new URLSearchParams({ snapshotId, analysisRunId, cursor: oversized }), repositoryId).ok).toBe(false);
  });
});

describe("analysis read models", () => {
  it("returns versioned status and recommended published run only for a successful requested snapshot", async () => {
    const db = pool([{ repositoryId, snapshotId, commitSha: "abc", snapshotFinishedAt: "2026-12-11T00:00:00Z", recommendedRunId: analysisRunId, runs: [{ id: analysisRunId, status: "partial", filesTotal: 4, filesProcessed: 3, coverage: { complete: false, reasons: ["unsupported_language"] } }] }]);
    const result = await getAnalysisStatus(repositoryId, snapshotId, { pool: db });
    expect(result).toMatchObject({ kind: "ok", value: { snapshot: { id: snapshotId }, recommendedPublishedRunId: analysisRunId, runs: [{ status: "partial", progressPercent: 75 }] } });
    const [sql, values] = (db as { query: ReturnType<typeof vi.fn> }).query.mock.calls[0];
    expect(sql).toContain("job.status = 'succeeded'");
    expect(sql).toContain("status IN ('succeeded','partial')");
    expect(values).toEqual([repositoryId, snapshotId, expect.any(String), expect.any(String)]);
    expect(sql).not.toContain("SELECT *");
  });
  it("uses explicit successful scope and stable keyset ordering for symbols without selecting source", async () => {
    const symbol = { id: randomUUID(), fileId, filePath: "src/a.ts", name: "answer", kind: "variable", parentName: null, parentKind: null, exportMetadata: { default: false }, startOffset: 0, endOffset: 3, startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, ordinal: 0 };
    const db = pool([{ ok: 1 }], [symbol, { ...symbol, id: randomUUID(), name: "extra", ordinal: 1 }]);
    const result = await getAnalysisSymbols({ scope, fileId: null, limit: 1, cursor: null }, { pool: db });
    expect(result).toMatchObject({ kind: "ok", value: { items: [{ name: "answer", file: { path: "src/a.ts" } }] } });
    if (result.kind === "ok") expect(decodeAnalysisCursor(result.value.nextCursor!, { ...scope, filter: "" })?.key).toEqual(["src/a.ts", "0", fileId, "0"]);
    const calls = (db as { query: ReturnType<typeof vi.fn> }).query.mock.calls;
    expect(calls[1][0]).toContain("run.status IN ('succeeded','partial')");
    expect(calls[1][0]).toContain("ORDER BY file.path COLLATE \"C\", symbol.start_offset, symbol.file_id, symbol.ordinal");
    expect(calls[1][0]).not.toMatch(/\bcontent_sha256\b|\bfile\.content\b/i);
    expect(calls[1][1]).toEqual([repositoryId, snapshotId, analysisRunId, null, null, null, null, null, 2]);
  });
  it("returns not_found for unpublished or foreign symbol scope", async () => {
    const db = pool([]);
    expect(await getAnalysisSymbols({ scope, fileId: null, limit: 20, cursor: null }, { pool: db })).toEqual({ kind: "not_found" });
  });
  it("supports incoming and outgoing reference queries with target snapshot joins and no fabricated external targets", async () => {
    const row = { id: randomUUID(), sourceFileId: fileId, sourcePath: "src/a.ts", targetFileId: null, targetPath: null, kind: "import", specifier: "pkg", specifierTruncated: false, resolutionStatus: "external", resolutionReason: null, externalKind: "bare_package", typeOnly: false, bindings: [], startOffset: 0, endOffset: 5, startLine: 1, startColumn: 1, endLine: 1, endColumn: 6 };
    const db = pool([{ ok: 1 }], [row]);
    const result = await getFileDependencies({ scope, fileId, direction: "outgoing", limit: 20, cursor: null }, { pool: db });
    expect(result).toMatchObject({ kind: "ok", value: { items: [{ target: null, resolutionStatus: "external", externalKind: "bare_package" }] } });
    const calls = (db as { query: ReturnType<typeof vi.fn> }).query.mock.calls;
    expect(calls[1][0]).toContain("run.snapshot_id = $2::uuid");
    expect(calls[1][0]).toContain("LEFT JOIN repository_files target ON target.id = ref.target_file_id AND target.indexing_job_id = run.snapshot_id");
    expect(calls[1][1][4]).toBe("outgoing");
  });
  it("creates a scope-bound reference cursor and uses deterministic continuation values", async () => {
    const row = { id: randomUUID(), sourceFileId: fileId, sourcePath: "src/a.ts", targetFileId: null, targetPath: null, kind: "import", specifier: "pkg", specifierTruncated: false, resolutionStatus: "external", resolutionReason: null, externalKind: "bare_package", typeOnly: false, bindings: [], startOffset: 4, endOffset: 9, startLine: 1, startColumn: 5, endLine: 1, endColumn: 10 };
    const db = pool([{ ok: 1 }], [row, { ...row, id: randomUUID(), startOffset: 11 }]);
    const first = await getFileDependencies({ scope, fileId, direction: "incoming", limit: 1, cursor: null }, { pool: db });
    expect(first.kind).toBe("ok"); if (first.kind !== "ok" || !first.value.nextCursor) return;
    const decoded = decodeAnalysisCursor(first.value.nextCursor, { ...scope, filter: `${fileId}:incoming` });
    expect(decoded?.key).toEqual(["src/a.ts", "4", row.id]);
    const secondDb = pool([{ ok: 1 }], []);
    await getFileDependencies({ scope, fileId, direction: "incoming", limit: 1, cursor: decoded }, { pool: secondDb });
    const call = (secondDb as { query: ReturnType<typeof vi.fn> }).query.mock.calls[1];
    expect(call[1]).toEqual([repositoryId, snapshotId, analysisRunId, fileId, "incoming", "src/a.ts", "4", row.id, 2]);
    expect(call[0]).toContain("ORDER BY source.path COLLATE \"C\", ref.start_offset, ref.id");
  });
  it("bounds graph output, deduplicates edges, includes observed cycles and preserves node-edge consistency", async () => {
    const a = { fileId, path: "a.ts", outcome: "parsed" }, b = { fileId: randomUUID(), path: "b.ts", outcome: "partial" };
    const edges = [
      { sourceFileId: a.fileId, sourcePath: "a.ts", targetFileId: b.fileId, targetPath: "b.ts", kind: "import", typeOnly: false, startOffset: 0 },
      { sourceFileId: b.fileId, sourcePath: "b.ts", targetFileId: a.fileId, targetPath: "a.ts", kind: "require", typeOnly: true, startOffset: 1 },
      { sourceFileId: a.fileId, sourcePath: "a.ts", targetFileId: b.fileId, targetPath: "b.ts", kind: "import", typeOnly: true, startOffset: 2 },
    ];
    const db = pool([{ pipelineVersion: "v", parserVersion: "p", status: "partial", coverageReport: { complete: false, incompleteReasons: ["parser_diagnostics"] } }], [a, b], edges);
    const result = await getDependencyGraph({ scope, nodeLimit: 2, edgeLimit: 5 }, { pool: db });
    expect(result).toMatchObject({ kind: "ok", value: { graph: { nodes: [{ path: "a.ts" }, { path: "b.ts" }], cycles: { components: [["a.ts", "b.ts"]], basis: "partial_persisted_analysis", absenceIsMeaningful: false }, truncation: { truncated: false } } } });
    if (result.kind === "ok") expect((result.value.graph as { edges: unknown[] }).edges).toEqual(expect.arrayContaining([expect.objectContaining({ referenceCount: 2, typeOnlyReferenceCount: 1, potentiallyRuntimeReferenceCount: 1 })]));
    const calls = (db as { query: ReturnType<typeof vi.fn> }).query.mock.calls;
    expect(calls[2][0]).toContain("ref.resolution_status = 'internal'");
    expect(calls[2][1][3]).toBe(10_001);
  });
  it("reports omitted graph nodes and edges without treating response truncation as full response coverage", async () => {
    const a = { fileId, path: "a.ts", outcome: "parsed" }, bId = randomUUID(), b = { fileId: bId, path: "b.ts", outcome: "parsed" };
    const edges = [
      { sourceFileId: a.fileId, sourcePath: "a.ts", targetFileId: bId, targetPath: "b.ts", kind: "import", typeOnly: false, startOffset: 0 },
      { sourceFileId: bId, sourcePath: "b.ts", targetFileId: a.fileId, targetPath: "a.ts", kind: "import", typeOnly: false, startOffset: 0 },
    ];
    const db = pool([{ pipelineVersion: "v", parserVersion: "p", status: "succeeded", coverageReport: { complete: true } }], [a, b], edges);
    const result = await getDependencyGraph({ scope, nodeLimit: 1, edgeLimit: 1 }, { pool: db });
    expect(result).toMatchObject({ kind: "ok", value: { graph: { nodes: [{ path: "a.ts" }], edges: [], cycles: { components: [["a.ts", "b.ts"]], responseTruncated: true, absenceIsMeaningful: true }, truncation: { truncated: true, nodesOmitted: 1, edgesOmitted: 2 } } } });
  });
  it("matches analyzer type-only semantics for inline imports, re-exports, mixed bindings, and statement-level imports", async () => {
    const sourceText = [
      'import { type InlineImport } from "./model";',
      'export { type InlineExport } from "./model";',
      'import { type MixedType, runtimeValue } from "./model";',
      'import type { StatementOnly } from "./model";',
    ].join("\n");
    const parsed = parserCore.parseSource("src/main.ts", sourceText);
    const target = parserCore.parseSource("src/model.ts", "export interface Model { value: string }");
    const expected = buildDependencyGraph([
      { path: "src/main.ts", analysis: parsed },
      { path: "src/model.ts", analysis: target },
    ]).edges[0]!;
    expect(expected).toMatchObject({ referenceCount: 4, typeOnlyReferenceCount: 3, potentiallyRuntimeReferenceCount: 1 });

    const sourceFileId = randomUUID(), targetFileId = randomUUID();
    const persistedEdges = parsed.moduleReferences.map((reference) => ({
      sourceFileId, sourcePath: "src/main.ts", targetFileId, targetPath: "src/model.ts",
      kind: reference.kind, typeOnly: reference.typeOnly, bindings: reference.bindings,
      startOffset: reference.range.start.offset,
    }));
    const db = pool(
      [{ pipelineVersion: "v", parserVersion: "p", status: "succeeded", coverageReport: { complete: true } }],
      [{ fileId: sourceFileId, path: "src/main.ts", outcome: "parsed" }, { fileId: targetFileId, path: "src/model.ts", outcome: "parsed" }],
      persistedEdges,
    );
    const result = await getDependencyGraph({ scope, nodeLimit: 20, edgeLimit: 20 }, { pool: db });
    expect(result).toMatchObject({ kind: "ok", value: { graph: { edges: [{ referenceCount: expected.referenceCount, typeOnlyReferenceCount: expected.typeOnlyReferenceCount, potentiallyRuntimeReferenceCount: expected.potentiallyRuntimeReferenceCount }] } } });
    if (result.kind === "ok") {
      const graph = result.value.graph as { edges: Array<{ evidence: Array<{ typeOnly: boolean }> }> };
      expect(graph.edges[0]?.evidence.map((entry) => entry.typeOnly)).toEqual(expected.evidence.map((entry) => entry.typeOnly));
    }
    const edgeSql = (db as { query: ReturnType<typeof vi.fn> }).query.mock.calls[2][0] as string;
    expect(edgeSql).toContain("ref.bindings");
  });
  it("sanitizes query failures as a database failure result", async () => {
    const query = vi.fn().mockRejectedValue(new Error("secret connection string"));
    expect(await getAnalysisStatus(repositoryId, snapshotId, { pool: { query } as never })).toEqual({ kind: "database_failure" });
  });
});
