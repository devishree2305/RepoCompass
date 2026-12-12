import { describe, expect, it, vi } from "vitest";
import { fetchAnalysisStatus, fetchDependencyPage, formatAnalysisState, isAnalysisActive, selectPublishedRun, type AnalysisStatus } from "./analysis-explorer";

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
});
