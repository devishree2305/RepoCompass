import { describe, expect, it, vi } from "vitest";
import type { Search } from "../search/params";
import type { RepositoryFileContentResult } from "../repositories/file-content-query";
import type { ExplanationRequest, Scope } from "./contracts";
import { extractQuestionTerms, retrieveEvidence } from "./retrieval";

const id = (digit: number) => "00000000-0000-0000-0000-" + String(digit).padStart(12, "0");
const commitSha = "a".repeat(40);
const scope = { repositoryId: id(1), snapshotId: id(2), commitSha, analysisRunId: null } satisfies Scope;
const request = { repositoryId: scope.repositoryId, snapshotId: scope.snapshotId, analysisRunId: null,
  question: 'What does "loadThing" do?' } satisfies ExplanationRequest;
const controller = () => new AbortController();
const path = (fileId: string, filePath: string) => ({ fileId, path: filePath });

function searchPage(query: Search, items: unknown[] = [], nextCursor: string | null = null) {
  return Response.json({ repositoryId: query.repositoryId, snapshotId: query.snapshotId,
    analysisRunId: query.analysisRunId, commitSha, mode: query.mode,
    filters: { directory: null, language: null }, items, nextCursor });
}

function stored(fileId: string, filePath: string, content: string): RepositoryFileContentResult {
  return { kind: "found", value: {
    repositoryId: scope.repositoryId,
    snapshot: { id: scope.snapshotId, commitSha, finishedAt: "2026-12-15T00:00:00.000000Z", fileCount: 10 },
    file: { id: fileId, path: filePath, language: "TypeScript", extension: ".ts", fileType: "source",
      sizeBytes: Buffer.byteLength(content), isEntryPoint: false, content },
  } };
}

function deps(input: ExplanationRequest = request) {
  const analysis = input.analysisRunId ? { status: "partial" as const, analyzedFiles: 6, eligibleFiles: 8 } : null;
  return {
    scope: vi.fn(async () => ({ scope: { ...scope, analysisRunId: input.analysisRunId },
      coverage: { indexedFiles: 10, storedTextFiles: 8, analysis } })),
    search: vi.fn(async (query: Search, signal: AbortSignal) => {
      signal.throwIfAborted();
      return searchPage(query);
    }),
    file: vi.fn(async (_scope: Scope, fileId: string, signal: AbortSignal): Promise<RepositoryFileContentResult> => {
      signal.throwIfAborted();
      return stored(fileId, fileId + ".ts", "function loadThing() {}");
    }),
    references: vi.fn(async () => ({ ranges: [] as { fileId: string; path: string; startOffset: number; endOffset: number }[],
      truncated: false })),
  };
}

describe("bounded explanation retrieval", () => {
  it("chooses quoted and distinctive terms deterministically without normalizing source literals", () => {
    expect(extractQuestionTerms('How does "cafe\u0301" in src/loader.ts call loadThing?')).toEqual(["cafe\u0301", "src/loader.ts"]);
    expect(extractQuestionTerms("What does loadThing return?")).toEqual(["loadThing", "return"]);
    expect(extractQuestionTerms("Explain how this works")).toEqual([]);
    expect(extractQuestionTerms('"loadThing" loadThing')).toEqual(["loadThing"]);
  });

  it("combines Path and Source without an analysis run, deduplicates the file, and preserves original text", async () => {
    const d = deps();
    const content = "// unseen\r\nconst cafe\u0301 = 'ðŸ˜€'; loadThing();\r\n";
    const startOffset = content.indexOf("loadThing");
    d.search.mockImplementation(async (query) => searchPage(query, [query.mode === "source"
      ? { ...path(id(3), "src/module.ts"), location: { startOffset, endOffset: startOffset + 9 } }
      : path(id(3), "src/module.ts")]));
    d.file.mockResolvedValue(stored(id(3), "src/module.ts", content));
    const result = await retrieveEvidence(request, controller().signal, d);
    expect(d.search.mock.calls.map(([query]) => [query.mode, query.analysisRunId, query.anchor, query.limit]))
      .toEqual([["path", null, null, 5], ["source", null, null, 5]]);
    expect(d.file).toHaveBeenCalledTimes(1);
    expect(d.references).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: "ok", scope, coverage: { indexedFiles: 10, storedTextFiles: 8,
      analysis: null, retrieval: { truncated: false, searches: 2, filesRead: 1 } },
    evidence: [{ fileId: id(3), kind: "source", analysisRunId: null, content, startOffset: 11, endOffset: content.length }] });
  });

  it("prioritizes exact published declarations, caps candidate work and marks a truncated partial run", async () => {
    const input = { ...request, analysisRunId: id(4), question: 'What does "loadThing" do in src/module.ts?' };
    const d = deps(input);
    d.search.mockImplementation(async (query) => {
      if (query.mode === "symbol" && query.q === "loadThing") {
        return searchPage(query, [{ ...path(id(99), id(99) + ".ts"), name: "loadThing",
          range: { start: { offset: 0 }, end: { offset: 23 } } }], "remaining");
      }
      if (query.mode === "path") return searchPage(query, [6, 7, 8, 9, 10].map((digit) => path(id(digit), id(digit) + ".ts")));
      return searchPage(query);
    });
    const result = await retrieveEvidence(input, controller().signal, d);
    expect(d.search).toHaveBeenCalledTimes(6);
    expect(d.file.mock.calls.map((call) => call[1])).toEqual([id(99), id(6), id(7), id(8)]);
    expect(d.references).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ kind: "ok", scope: { analysisRunId: id(4) },
      coverage: { analysis: { status: "partial", analyzedFiles: 6, eligibleFiles: 8 },
        retrieval: { truncated: true, searches: 6, filesRead: 4 } },
      evidence: [{ kind: "symbol", analysisRunId: id(4) },
        { kind: "path", analysisRunId: null }, { kind: "path", analysisRunId: null }, { kind: "path", analysisRunId: null }] });
  });

  it("adds validated optional reference ranges tied to the published run", async () => {
    const input = { ...request, analysisRunId: id(4) };
    const d = deps(input);
    const content = "import { util } from './util';\r\n\r\n" + "// context\r\n".repeat(8) + "export function loadThing() {}";
    const anchor = content.indexOf("loadThing");
    d.search.mockImplementation(async (query) => searchPage(query, query.mode === "source"
      ? [{ ...path(id(3), "src/module.ts"), location: { startOffset: anchor, endOffset: anchor + 9 } }] : []));
    d.file.mockResolvedValue(stored(id(3), "src/module.ts", content));
    d.references.mockResolvedValue({ truncated: false, ranges: [
      { fileId: id(3), path: "src/module.ts", startOffset: 0, endOffset: 28 },
      { fileId: id(11), path: "../other.ts", startOffset: 0, endOffset: 28 },
    ] });
    const result = await retrieveEvidence(input, controller().signal, d);
    expect(result).toMatchObject({ kind: "ok", coverage: { retrieval: { truncated: true } },
      evidence: [{ kind: "source", analysisRunId: null },
        { kind: "dependency", analysisRunId: id(4), fileId: id(3), path: "src/module.ts", startOffset: 0 }] });
  });

  it("caps excerpts in UTF-8 and avoids splitting UTF-16 surrogate pairs and CRLF", async () => {
    const d = deps();
    const content = "loadThing cafe\u0301 \r\n" + "ðŸ˜€".repeat(1_000) + "\r\n";
    d.search.mockImplementation(async (query) => searchPage(query, query.mode === "source"
      ? [{ ...path(id(3), "src/module.ts"), location: { startOffset: 0, endOffset: 9 } }] : []));
    d.file.mockResolvedValue(stored(id(3), "src/module.ts", content));
    const result = await retrieveEvidence(request, controller().signal, d);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    const [item] = result.evidence;
    const excerpt = item.content.slice(item.startOffset, item.endOffset);
    expect(excerpt.startsWith("loadThing cafe\u0301 \r\n")).toBe(true);
    expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(2048);
    expect(excerpt).not.toMatch(/\p{Cs}|\r$/u);
  });

  it("keeps a literal match in a smaller live evidence window", async () => {
    const d = deps();
    const content = "const value = loadThing();" + "x".repeat(3000);
    const startOffset = content.indexOf("loadThing");
    d.search.mockImplementation(async (query) => searchPage(query, query.mode === "source"
      ? [{ ...path(id(3), "src/module.ts"), location: { startOffset, endOffset: startOffset + 9 } }] : []));
    d.file.mockResolvedValue(stored(id(3), "src/module.ts", content));
    const result = await retrieveEvidence(request, controller().signal, d, 768);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    const [item] = result.evidence;
    const excerpt = item.content.slice(item.startOffset, item.endOffset);
    expect(excerpt).toContain("loadThing");
    expect(Buffer.byteLength(excerpt)).toBe(768);
  });

  it("omits sensitive file paths and text without returning evidence", async () => {
    const input = { ...request, focusFileId: id(3) };
    const d = deps(input);
    d.file.mockResolvedValue(stored(id(3), "src/module.ts", "-----BEGIN PRIVATE KEY-----\nplaceholder\n"));
    d.search.mockImplementation(async (query) => searchPage(query, query.mode === "path" ? [path(id(4), ".env.local")] : []));
    const result = await retrieveEvidence(input, controller().signal, d);
    expect(d.file).toHaveBeenCalledTimes(1);
    expect(d.file.mock.calls[0][1]).toBe(id(3));
    expect(result).toMatchObject({ kind: "ok", coverage: { retrieval: { truncated: true } }, evidence: [] });
  });

  it("rejects a cross-snapshot search result before reading files", async () => {
    const d = deps();
    d.search.mockImplementation(async (query) => searchPage({ ...query, snapshotId: id(17) }, [path(id(3), "src/module.ts")]));
    expect(await retrieveEvidence(request, controller().signal, d)).toEqual({ kind: "unavailable" });
    expect(d.file).not.toHaveBeenCalled();
  });

  it("fails closed if a pinned file result names a different path", async () => {
    const d = deps();
    d.search.mockImplementation(async (query) => searchPage(query, query.mode === "path" ? [path(id(3), "src/module.ts")] : []));
    d.file.mockResolvedValue(stored(id(3), "src/other.ts", "loadThing()"));
    expect(await retrieveEvidence(request, controller().signal, d)).toEqual({ kind: "unavailable" });
    expect(d.references).not.toHaveBeenCalled();
  });

  it("rejects a missing repository/snapshot/run/focus before searching", async () => {
    const input = { ...request, analysisRunId: id(4), focusFileId: id(5) };
    const d = deps(input);
    const resolveScope = vi.fn(async () => null);
    expect(await retrieveEvidence(input, controller().signal, { ...d, scope: resolveScope })).toEqual({ kind: "not_found" });
    expect(resolveScope).toHaveBeenCalledWith(input, expect.any(AbortSignal));
    expect(d.search).not.toHaveBeenCalled();
    expect(d.file).not.toHaveBeenCalled();
  });

  it("stops after a Search 503 or active cancellation even with a previous candidate", async () => {
    for (const abort of [false, true]) {
      const d = deps();
      const signal = controller();
      d.search.mockImplementation(async (query) => {
        if (query.mode === "path") return searchPage(query, [path(id(3), "src/module.ts")]);
        if (abort) signal.abort();
        return Response.json({}, { status: 503 });
      });
      expect(await retrieveEvidence(request, signal.signal, d)).toEqual({ kind: "unavailable" });
      expect(d.search).toHaveBeenCalledTimes(2);
      expect(d.file).not.toHaveBeenCalled();
    }
  });

  it("keeps distinct source literals whose case differs", () => {
    expect(extractQuestionTerms('Explain "getMap" and "getmap"')).toEqual(["getMap", "getmap"]);
  });

  it("uses the monotonic deadline even when a timer callback has not run", async () => {
    const d = deps();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      d.search.mockImplementation(async (query) => {
        now = 3_501;
        return searchPage(query, [path(id(3), "src/module.ts")]);
      });
      expect(await retrieveEvidence(request, controller().signal, d)).toEqual({ kind: "unavailable" });
      expect(d.search).toHaveBeenCalledTimes(1);
      expect(d.file).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("can use earlier candidates after pre-checkout capacity rejection", async () => {
    const d = deps();
    d.search.mockImplementation(async (query) => query.mode === "path"
      ? searchPage(query, [path(id(3), "src/module.ts")]) : Response.json({}, { status: 429 }));
    d.file.mockResolvedValue(stored(id(3), "src/module.ts", "loadThing();"));
    expect(await retrieveEvidence(request, controller().signal, d)).toMatchObject({ kind: "ok",
      coverage: { retrieval: { truncated: true, searches: 2 } }, evidence: [{ kind: "path" }] });
    expect(d.search).toHaveBeenCalledTimes(2);
  });

  it("stops after a required file read failure and treats optional dependency failure as truncated", async () => {
    const input = { ...request, analysisRunId: id(4) };
    const d = deps(input);
    d.search.mockImplementation(async (query) => searchPage(query, query.mode === "path"
      ? [path(id(3), "src/module.ts"), path(id(11), "src/other.ts")] : []));
    d.file.mockRejectedValueOnce(new Error("internal failure"));
    expect(await retrieveEvidence(input, controller().signal, d)).toEqual({ kind: "unavailable" });
    expect(d.file).toHaveBeenCalledTimes(1);
    d.file.mockResolvedValueOnce(stored(id(3), "src/module.ts", "loadThing();"));
    d.file.mockResolvedValueOnce(stored(id(11), "src/other.ts", "loadThing();"));
    d.references.mockRejectedValueOnce(new Error("optional failure"));
    expect(await retrieveEvidence(input, controller().signal, d)).toMatchObject({ kind: "ok",
      coverage: { retrieval: { truncated: true } }, evidence: [{ kind: "path" }, { kind: "path" }] });
  });
});
