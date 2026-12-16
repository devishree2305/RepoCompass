import { describe, expect, it } from "vitest";

import { prepareCitations, validateProviderOutput } from "./citations";
import type { Citation, EvidenceDraft, Scope } from "./contracts";

const scope: Scope = {
  repositoryId: "10000000-0000-4000-8000-000000000001",
  snapshotId: "20000000-0000-4000-8000-000000000002",
  analysisRunId: "30000000-0000-4000-8000-000000000003",
  commitSha: "abcdef".repeat(6) + "abab",
};

function draft(overrides: Partial<EvidenceDraft> = {}): EvidenceDraft {
  return {
    repositoryId: scope.repositoryId,
    snapshotId: scope.snapshotId,
    analysisRunId: null,
    fileId: "40000000-0000-4000-8000-000000000004",
    kind: "source",
    path: "src/a.ts",
    content: "const a = true;",
    startOffset: 0,
    endOffset: 15,
    ...overrides,
  };
}

function providerResult(id: string, text = "The source exports a constant."): string {
  return JSON.stringify({ status: "answered", sections: [{ text, evidenceIds: [id] }] });
}

describe("pinned citation preparation", () => {
  it("uses exact UTF-16 slices and CRLF line positions with astral and combining characters", () => {
    const content = "line 1\r\n😀 e\u0301\r\nline 3";
    const startOffset = content.indexOf("😀");
    const endOffset = startOffset + "😀 e\u0301".length;
    const [citation] = prepareCitations(scope, [draft({ content, startOffset, endOffset })]);
    expect(citation).toMatchObject({
      id: expect.stringMatching(/^e_[a-f0-9]{32}$/),
      fileId: draft().fileId,
      path: "src/a.ts",
      excerpt: "😀 e\u0301",
      range: { startOffset, endOffset, startLine: 2, endLine: 2 },
    });
  });

  it("rejects reversed, unbounded, split-surrogate, split-CRLF, and noninteger ranges", () => {
    const content = "😀\r\nletter";
    const ranges: Array<[number, number]> = [[1, 4], [0, 1], [0, 3], [0, 300], [-1, 2], [4, 2], [0.5, 2]];
    expect(prepareCitations(scope, ranges.map(([startOffset, endOffset]) =>
      draft({ content, startOffset, endOffset })))).toEqual([]);
  });

  it("rejects mismatched repo/snapshot/run, unsafe paths, and malformed file IDs", () => {
    const wrong = "50000000-0000-4000-8000-000000000005";
    expect(prepareCitations(scope, [
      draft({ repositoryId: wrong }), draft({ snapshotId: wrong }),
      draft({ kind: "symbol", analysisRunId: wrong }), draft({ kind: "dependency" }),
      draft({ fileId: "not-a-file-id" }), draft({ path: "../source.ts" }),
      draft({ analysisRunId: scope.analysisRunId }),
    ])).toEqual([]);
    expect(prepareCitations({ ...scope, analysisRunId: null }, [
      draft({ kind: "symbol", analysisRunId: scope.analysisRunId }),
    ])).toEqual([]);
    expect(prepareCitations(scope, [
      draft({ kind: "dependency", analysisRunId: scope.analysisRunId }),
    ])).toMatchObject([{ kind: "dependency", analysisRunId: scope.analysisRunId }]);
  });

  it("rejects sensitive files and known credential patterns even outside the selected excerpt", () => {
    const content = "const a = true;\nexample=" + "ghp_" + "X".repeat(24);
    expect(prepareCitations(scope, [
      draft({ path: "src/.env.local" }),
      draft({ path: ".aws/config" }),
      draft({ path: "src/example.pem" }),
      draft({ content }),
    ])).toEqual([]);
  });

  it("deduplicates overlapping evidence, bounds excerpt/result bytes, and mints request-local IDs", () => {
    const content = "a".repeat(2_049);
    const base = draft({ content });
    const excerpts = prepareCitations(scope, [
      { ...base, endOffset: 2_049 }, { ...base, endOffset: 2_048 },
      { ...base, startOffset: 1, endOffset: 2 },
    ]);
    expect(excerpts).toHaveLength(1);
    expect(excerpts[0].excerpt).toHaveLength(2_048);
    expect(prepareCitations(scope, [{ ...base, endOffset: 2_048 }])[0].id).not.toBe(excerpts[0].id);

    const largeSet = prepareCitations(scope, Array.from({ length: 8 }, (_, index) => draft({
      fileId: "40000000-0000-4000-8000-00000000000" + index,
      content: '"'.repeat(2_048),
      endOffset: 2_048,
    })));
    expect(largeSet.length).toBeGreaterThan(0);
    expect(largeSet.length).toBeLessThan(8);
    expect(Buffer.byteLength(JSON.stringify(largeSet))).toBeLessThanOrEqual(12 * 1_024);
  });
});

describe("provider output validation", () => {
  function prepared(): Citation[] {
    return prepareCitations(scope, [draft()]);
  }

  it("resolves citation navigation metadata from the evidence map and permits reuse across sections", () => {
    const citations = prepared();
    const { id } = citations[0];
    const sections = [{ text: "One.", evidenceIds: [id] }, { text: "Two.", evidenceIds: [id] }];
    const raw = JSON.stringify({ status: "answered", sections });
    expect(validateProviderOutput(raw, citations)).toEqual({ status: "answered", sections, citations });
  });

  it("rejects IDs from different requests, unknown or malformed IDs, and duplicate IDs within a section", () => {
    const citations = prepared();
    const { id } = citations[0];
    for (const invalid of [prepared()[0].id, "not-an-id", "e_" + "0".repeat(32)]) {
      expect(validateProviderOutput(providerResult(invalid), citations)).toBeNull();
    }
    const raw = JSON.stringify({ status: "answered", sections: [{ text: "One.", evidenceIds: [id, id] }] });
    expect(validateProviderOutput(raw, citations)).toBeNull();
  });

  it("rejects unsupported sections, provider navigation fields, and insufficient evidence carrying prose", () => {
    const citations = prepared();
    const { id } = citations[0];
    const invalid: unknown[] = [
      { status: "answered", sections: [] },
      { status: "answered", sections: [{ text: "uncited", evidenceIds: [] }] },
      { status: "answered", sections: [{ text: "one", evidenceIds: [id], path: "wrong.ts" }] },
      { status: "answered", sections: [{ text: "one", evidenceIds: [id] }], citations },
      { status: "answered", sections: Array.from({ length: 7 }, () => ({ text: "x", evidenceIds: [id] })) },
      { status: "insufficient_evidence", sections: [{ text: "one", evidenceIds: [] }] },
      { status: "insufficient_evidence", sections: [], reason: "raw provider error" },
    ];
    for (const raw of invalid) expect(validateProviderOutput(JSON.stringify(raw), citations)).toBeNull();
    expect(validateProviderOutput('{"status":"insufficient_evidence","sections":[]}', citations))
      .toEqual({ status: "insufficient_evidence" });
  });

  it("rejects malformed, oversized, nontext, and control-bearing responses", () => {
    const citations = prepared();
    const { id } = citations[0];
    const invalid = [
      "{", null, { status: "insufficient_evidence", sections: [] }, " ".repeat(64 * 1_024 + 1),
      providerResult(id, "😀".repeat(513)), providerResult(id, "empty?\u0000"),
      providerResult(id, "  "), providerResult(id, "\ud800"),
    ];
    for (const raw of invalid) expect(validateProviderOutput(raw, citations)).toBeNull();
  });
});
