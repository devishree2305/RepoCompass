import { describe, expect, it, vi } from "vitest";
import type { Citation } from "../explanations/contracts";
import type { ExplorerApiResult, FileContent } from "./file-explorer";
import { askRepository, isExplanationResult, readExplanationCitation, validQuestion } from "./repository-explanations";

const request = { repositoryId: "repo", snapshotId: "snapshot", analysisRunId: null, question: "How does it work?" };
const result = {
  scope: { repositoryId: "repo", snapshotId: "snapshot", analysisRunId: null, commitSha: "abc" },
  coverage: { indexedFiles: 1, storedTextFiles: 1, analysis: null, retrieval: { truncated: false, searches: 1, filesRead: 1 } },
  status: "insufficient_evidence", reason: "evidence_too_narrow",
};
const content = 'const marker = "🐧";\r\nexport const pool = 5;';
const excerpt = "export const pool = 5;";
const startOffset = content.indexOf(excerpt);
const citation: Citation = {
  id: `e_${"a".repeat(32)}`, fileId: "pool", path: "src/pool.ts", analysisRunId: null,
  kind: "source", excerpt, range: { startOffset, endOffset: content.length, startLine: 2, endLine: 2 },
};
const preview: FileContent = {
  repositoryId: request.repositoryId,
  snapshot: { id: request.snapshotId, commitSha: "abc", finishedAt: "2026-12-17", fileCount: 1 },
  file: { type: "file", fileId: citation.fileId, path: citation.path, name: "pool.ts", language: "TypeScript",
    fileType: "source", extension: ".ts", sizeBytes: 50, isEntryPoint: false, content },
};

describe("explanation client", () => {
  it("validates question bounds and control characters", () => {
    expect(validQuestion(" What is this? ")).toBe(true);
    expect(validQuestion("x".repeat(801))).toBe(false);
    expect(validQuestion("\u0000")).toBe(false);
  });
  it("rejects responses for another snapshot or run", () => {
    expect(isExplanationResult(result, request)).toBe(true);
    expect(isExplanationResult(result, { ...request, snapshotId: "other" })).toBe(false);
    expect(isExplanationResult(result, { ...request, analysisRunId: "other" })).toBe(false);
  });
  it("requires exact run ownership for each citation kind", () => {
    const run = { ...request, analysisRunId: "run" };
    const answer = (item: Citation, analysisRunId: string | null = run.analysisRunId) => ({
      ...result, scope: { ...result.scope, analysisRunId }, status: "answered", generation: "fixture",
      citations: [item], sections: [{ text: "Pool configuration", evidenceIds: [item.id] }],
    });
    for (const kind of ["path", "source"] as const) {
      expect(isExplanationResult(answer({ ...citation, kind }), run)).toBe(true);
      expect(isExplanationResult(answer({ ...citation, kind, analysisRunId: "run" }), run)).toBe(false);
    }
    for (const kind of ["symbol", "dependency"] as const) {
      expect(isExplanationResult(answer({ ...citation, kind, analysisRunId: "run" }), run)).toBe(true);
      expect(isExplanationResult(answer({ ...citation, kind, analysisRunId: "other-run" }), run)).toBe(false);
      expect(isExplanationResult(answer({ ...citation, kind, analysisRunId: null }), run)).toBe(false);
      expect(isExplanationResult(answer({ ...citation, kind, analysisRunId: null }, null), request)).toBe(false);
    }
  });
  it("sends consent only when given and maps quota errors safely", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: { code: "quota_exceeded", message: "private" } }, { status: 429 }));
    const response = await askRepository({ ...request, groqConsent: true }, new AbortController().signal, fetcher);
    expect(response.ok).toBe(false);
    if (!response.ok) expect(response.error.code).toBe("quota_exceeded");
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).groqConsent).toBe(true);
  });
  it.each([
    [401, "owner_authorization_required", "An authorized owner session is required to request explanations."],
    [503, "mutation_access_unavailable", "Explanation access is unavailable. Contact the owner."],
    [429, "owner_access_rate_limited", "Access attempts are temporarily limited. Try again later."],
    [403, "cross_origin", "The request could not be verified. Refresh the page and try again."],
  ] as const)("maps access status %i / %s without forwarding credentials", async (status, code, message) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code, message: "private diagnostic" } }, { status }));
    expect(await askRepository(request, new AbortController().signal, fetcher)).toEqual({ ok: false, error: { code, message } });
    expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({ "Content-Type": "application/json" });
  });
});

describe("pinned explanation citation preview", () => {
  it("can reopen the same citation and verifies the exact UTF-16 excerpt each time", async () => {
    const readFile = vi.fn().mockResolvedValue({ ok: true, value: preview });
    const first = new AbortController();
    expect(await readExplanationCitation(request, citation, readFile, first.signal)).toEqual({ ok: true, value: preview });
    first.abort();
    const reopened = new AbortController();
    expect(await readExplanationCitation(request, citation, readFile, reopened.signal)).toEqual({ ok: true, value: preview });
    expect(readFile.mock.calls).toEqual([
      [{ repositoryId: request.repositoryId, snapshotId: request.snapshotId, fileId: citation.fileId, path: citation.path }, first.signal],
      [{ repositoryId: request.repositoryId, snapshotId: request.snapshotId, fileId: citation.fileId, path: citation.path }, reopened.signal],
    ]);
  });

  it("rejects late preview data from a superseded read even when the transport ignores cancellation", async () => {
    let finishFirst!: (result: ExplorerApiResult<FileContent>) => void;
    const firstRead = new Promise<ExplorerApiResult<FileContent>>(resolve => { finishFirst = resolve; });
    const nextCitation = { ...citation, fileId: "other-pool", path: "src/other-pool.ts" };
    const nextPreview = { ...preview, file: { ...preview.file, fileId: nextCitation.fileId, path: nextCitation.path } };
    const readFile = vi.fn().mockReturnValueOnce(firstRead).mockResolvedValueOnce({ ok: true, value: nextPreview });
    const old = new AbortController();
    const pending = readExplanationCitation(request, citation, readFile, old.signal);
    old.abort();
    expect(await readExplanationCitation(request, nextCitation, readFile, new AbortController().signal)).toEqual({ ok: true, value: nextPreview });
    finishFirst({ ok: true, value: preview });
    expect(await pending).toMatchObject({ ok: false, code: "aborted" });
  });

  it("rejects mismatched file pins and excerpts before rendering the preview", async () => {
    for (const invalid of [
      { ...preview, repositoryId: "other-repo" },
      { ...preview, snapshot: { ...preview.snapshot, id: "other-snapshot" } },
      { ...preview, file: { ...preview.file, fileId: "other-file" } },
      { ...preview, file: { ...preview.file, path: "src/other-path.ts" } },
      { ...preview, file: { ...preview.file, content: content.replace("pool = 5", "pool = 4") } },
    ]) {
      const readFile = vi.fn().mockResolvedValue({ ok: true, value: invalid });
      expect(await readExplanationCitation(request, citation, readFile, new AbortController().signal)).toMatchObject({
        ok: false, code: "invalid_response",
      });
    }
  });
});
