import { describe, expect, it, vi } from "vitest";
import { askRepository, isExplanationResult, validQuestion } from "./repository-explanations";

const request = { repositoryId: "repo", snapshotId: "snapshot", analysisRunId: null, question: "How does it work?" };
const result = {
  scope: { repositoryId: "repo", snapshotId: "snapshot", analysisRunId: null, commitSha: "abc" },
  coverage: { indexedFiles: 1, storedTextFiles: 1, analysis: null, retrieval: { truncated: false, searches: 1, filesRead: 1 } },
  status: "insufficient_evidence", reason: "evidence_too_narrow",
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
  it("sends consent only when given and maps quota errors safely", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: { code: "quota_exceeded", message: "private" } }, { status: 429 }));
    const response = await askRepository({ ...request, groqConsent: true }, new AbortController().signal, fetcher);
    expect(response.ok).toBe(false);
    if (!response.ok) expect(response.error.code).toBe("quota_exceeded");
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).groqConsent).toBe(true);
  });
});
