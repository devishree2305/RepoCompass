import { describe, expect, it, vi } from "vitest";
import { fetchAnalysisStatus, fetchDependencyGraph, fetchDependencyPage, fetchSymbolPage, formatAnalysisState, isAnalysisActive, selectPublishedRun, type AnalysisStatus } from "./analysis-explorer";

const status = {
  repositoryId: "b6be71ab-ea13-4557-8065-082c0062acfa",
  snapshot: { id: "d1b2c3d4-ea13-4557-8065-082c0062acfa", commitSha: null, finishedAt: "2026-01-01T00:00:00Z" },
  recommendedPublishedRunId: "e1b2c3d4-ea13-4557-8065-082c0062acfa", state: "running", currentRun: null, runCount: 2, runsTruncated: false,
  runs: [
    { id: "e1b2c3d4-ea13-4557-8065-082c0062acfa", snapshotId: "d1b2c3d4-ea13-4557-8065-082c0062acfa", pipelineVersion: "m6.4", parserVersion: "5.9.3", status: "partial", attemptCount: 1, filesTotal: 2, filesProcessed: 2, progressPercent: 100, filesAnalyzed: 1, filesSkipped: 1, symbolsTotal: 3, referencesTotal: 1, coverageComplete: false, coverage: null, failure: null, createdAt: "2026-01-01T00:00:00Z", startedAt: null, finishedAt: null },
    { id: "f1b2c3d4-ea13-4557-8065-082c0062acfa", snapshotId: "d1b2c3d4-ea13-4557-8065-082c0062acfa", pipelineVersion: "m6.4", parserVersion: "5.9.3", status: "failed", attemptCount: 1, filesTotal: 2, filesProcessed: 0, progressPercent: 0, filesAnalyzed: 0, filesSkipped: 0, symbolsTotal: 0, referencesTotal: 0, coverageComplete: false, coverage: null, failure: null, createdAt: "2026-01-01T00:00:00Z", startedAt: null, finishedAt: null },
  ],
} as AnalysisStatus;

describe("analysis explorer selections", () => {
  it("prefers the API-recommended published run and never selects a failed run", () => {
    expect(selectPublishedRun(status, null)?.id).toBe(status.recommendedPublishedRunId);
    expect(selectPublishedRun(status, status.runs[1].id)).toBeNull();
  });
  it("preserves active lifecycle states separately from the published snapshot", () => {
    expect(isAnalysisActive(status)).toBe(true);
    expect(formatAnalysisState("partial")).toBe("Partial");
    expect(formatAnalysisState("unavailable")).toBe("Unavailable");
  });
  it("pins status requests to repository and snapshot and sanitizes unexpected server errors", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toContain(`/${status.repositoryId}/analysis?snapshotId=${status.snapshot.id}`);
      return Response.json({ analysis: status });
    }) as unknown as typeof fetch;
    const result = await fetchAnalysisStatus(status.repositoryId, status.snapshot.id, new AbortController().signal, fetcher);
    expect(result.ok).toBe(true);

    const failureFetcher = vi.fn(async () => Response.json({ error: { code: "internal_error", message: "database password leak" } }, { status: 500 })) as unknown as typeof fetch;
    const failed = await fetchAnalysisStatus(status.repositoryId, status.snapshot.id, new AbortController().signal, failureFetcher);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.message).not.toContain("password");
  });
  it("rejects malformed dependency bindings before the UI reads their type-only flags", async () => {
    const fetcher = vi.fn(async () => Response.json({
      repositoryId: status.repositoryId, snapshotId: status.snapshot.id, analysisRunId: status.runs[0].id,
      fileId: status.runs[0].id, direction: "outgoing", nextCursor: null,
      items: [{ id: status.runs[0].id, source: { fileId: status.runs[0].id, path: "src/a.ts" }, target: null, kind: "import", specifier: "pkg", specifierTruncated: false, resolutionStatus: "external", resolutionReason: null, externalKind: "package", typeOnly: false, bindings: [null], range: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 1, line: 1, column: 2 } } }],
    })) as unknown as typeof fetch;
    const result = await fetchDependencyPage({ repositoryId: status.repositoryId, snapshotId: status.snapshot.id, analysisRunId: status.runs[0].id, fileId: status.runs[0].id, direction: "outgoing", cursor: null, signal: new AbortController().signal }, fetcher);
    expect(result).toMatchObject({ ok: false, code: "invalid_response" });
  });
  it("accepts the documented symbols and dependency page envelopes and field projections", async () => {
    const fileId = status.runs[0].id;
    const targetFileId = "a2b3c4d5-ea13-4557-8065-082c0062acfa";
    const symbolResponse = { repositoryId: status.repositoryId, snapshotId: status.snapshot.id, analysisRunId: status.runs[0].id, nextCursor: null,
      items: [{ id: fileId, file: { id: fileId, path: "src/a.ts" }, name: "run", kind: "function", parent: null,
        export: { declarationModifier: true, default: false, exportedNames: ["run"] },
        range: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 3, line: 1, column: 4 } } }] };
    const symbolResult = await fetchSymbolPage({ repositoryId: status.repositoryId, snapshotId: status.snapshot.id, analysisRunId: status.runs[0].id, fileId, cursor: null, signal: new AbortController().signal }, vi.fn(async () => Response.json(symbolResponse)) as unknown as typeof fetch);
    expect(symbolResult).toMatchObject({ ok: true, value: { items: [{ name: "run", range: { start: { offset: 0 } } }] } });

    const dependencyResponse = { repositoryId: status.repositoryId, snapshotId: status.snapshot.id, analysisRunId: status.runs[0].id, fileId, direction: "outgoing", nextCursor: null,
      items: [{ id: fileId, source: { fileId, path: "src/a.ts" }, target: { fileId: targetFileId, path: "src/b.ts" }, kind: "import", specifier: "./b", specifierTruncated: false, resolutionStatus: "internal", resolutionReason: null, externalKind: null, typeOnly: true, bindings: [{ kind: "named", typeOnly: true, imported: "Thing", local: "Thing" }],
        range: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 8, line: 1, column: 9 } } }] };
    const dependencyResult = await fetchDependencyPage({ repositoryId: status.repositoryId, snapshotId: status.snapshot.id, analysisRunId: status.runs[0].id, fileId, direction: "outgoing", cursor: null, signal: new AbortController().signal }, vi.fn(async () => Response.json(dependencyResponse)) as unknown as typeof fetch);
    expect(dependencyResult).toMatchObject({ ok: true, value: { items: [{ resolutionStatus: "internal", bindings: [{ typeOnly: true }] }] } });
  });
  it("accepts the actual analysis-wrapped graph response with bounded nodes, edges, and offset-only evidence", async () => {
    const fileId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const nodes = Array.from({ length: 118 }, (_, index) => ({ id: fileId(index + 1), path: `src/file-${index}.ts`, outcome: "analyzed" }));
    const edges = Array.from({ length: 241 }, (_, index) => {
      const source = index % nodes.length; const target = (source + 1) % nodes.length;
      return { sourceFileId: nodes[source].id, targetFileId: nodes[target].id, sourcePath: nodes[source].path, targetPath: nodes[target].path,
        referenceCount: 1, typeOnlyReferenceCount: 0, potentiallyRuntimeReferenceCount: 1,
        evidence: [{ kind: "import", typeOnly: false, startOffset: 17 }] };
    });
    const body = { analysis: {
      repositoryId: status.repositoryId, snapshotId: status.snapshot.id, analysisRunId: status.runs[0].id,
      pipelineVersion: "repo-analysis-m6.4.0", parserVersion: "typescript-5.9.3", status: "partial", coverage: { complete: false },
      graph: { nodes, edges, cycles: { components: [], basis: "partial_persisted_analysis", analysisCoverageComplete: false, responseTruncated: false, absenceIsMeaningful: false },
        truncation: { truncated: false, nodesReturned: 118, nodesOmitted: 0, edgesReturned: 241, edgesOmitted: 0 } },
    } };
    const fetcher = vi.fn(async () => Response.json(body)) as unknown as typeof fetch;
    const result = await fetchDependencyGraph({ repositoryId: status.repositoryId, snapshotId: status.snapshot.id, analysisRunId: status.runs[0].id, signal: new AbortController().signal }, fetcher);
    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(result.value.graph.nodes).toHaveLength(118);
      expect(result.value.graph.edges).toHaveLength(241);
      expect(result.value.graph.edges[0].evidence[0]).toEqual({ kind: "import", typeOnly: false, startOffset: 17 });
      expect(result.value.graph.edges[0].evidence[0]).not.toHaveProperty("range");
    }
  });
});
