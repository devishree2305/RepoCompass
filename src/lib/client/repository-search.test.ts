import { describe, expect, it, vi } from "vitest";
import { fetchRepositorySearch, validateSearchQuery, type SearchPage, type SearchRequest } from "./repository-search";

const repositoryId = "a0000000-0000-0000-0000-000000000001";
const snapshotId = "a0000000-0000-0000-0000-000000000002";
const runId = "a0000000-0000-0000-0000-000000000003";
const fileId = "a0000000-0000-0000-0000-000000000004";
const input = { repositoryId, snapshotId, mode: "path", query: "main" } satisfies SearchRequest;
const file = { fileId, path: "src/main.ts", language: "TypeScript", extension: ".ts", fileType: "source", sizeBytes: 30, isEntryPoint: true } as const;
const pathPage = {
  repositoryId, snapshotId, commitSha: null, analysisRunId: null, mode: "path",
  filters: { directory: null, language: null }, nextCursor: "opaque_next", items: [file],
  coverage: { basis: "indexed_files", indexedFiles: 6 },
} satisfies SearchPage;
const signal = new AbortController().signal;
const respond = (body: unknown, status = 200) => vi.fn<typeof fetch>().mockImplementation(async () => Response.json(body, { status }));

describe("repository search client", () => {
  it("pins Path to the snapshot and omits the root directory and run", async () => {
    const fetcher = respond(pathPage);
    const result = await fetchRepositorySearch({ ...input, repositoryId: repositoryId.toUpperCase(), directory: "/" }, signal, fetcher);
    expect(result).toEqual({ ok: true, value: pathPage });
    expect(fetcher).toHaveBeenCalledWith(
      "/api/repositories/" + repositoryId.toUpperCase() + "/search?snapshotId=" + snapshotId + "&mode=path&q=main",
      { signal, cache: "no-store" },
    );
  });

  it("pins Symbol scope and validates its declaration and coverage", async () => {
    const page = {
      ...pathPage, mode: "symbol", analysisRunId: runId,
      filters: { directory: "src", language: "TypeScript" },
      coverage: {
        basis: "published_symbols", status: "partial", complete: false, indexedFiles: 6,
        totalFiles: 6, analyzedFiles: 5, skippedFiles: 1, reasons: ["Skipped one file"], reasonsTruncated: false,
      },
      items: [{
        ...file, symbolId: "a0000000-0000-0000-0000-000000000005", name: "main", kind: "function",
        range: { start: { offset: 1, line: 1, column: 2 }, end: { offset: 5, line: 1, column: 6 } },
      }],
    } satisfies SearchPage;
    const request = {
      ...input, mode: "symbol", analysisRunId: runId, directory: "src", language: "TypeScript", cursor: "opaque_anchor", limit: 1,
    } satisfies SearchRequest;
    const fetcher = respond(page);
    expect(await fetchRepositorySearch(request, signal, fetcher)).toEqual({ ok: true, value: page });
    expect(new URL(String(fetcher.mock.calls[0][0]), "https://example.invalid").searchParams).toEqual(
      new URLSearchParams({ snapshotId, mode: "symbol", q: "main", analysisRunId: runId, directory: "src", language: "TypeScript", limit: "1", cursor: "opaque_anchor" }),
    );
    expect(await fetchRepositorySearch(request, signal, respond({ ...page, analysisRunId: fileId }))).toMatchObject({ code: "invalid_response" });
    expect(await fetchRepositorySearch(request, signal, respond({ ...page, items: [file] }))).toMatchObject({ code: "invalid_response" });
  });

  it("validates Source evidence at UTF-16 offsets and preserves the literal query", async () => {
    const page = {
      ...pathPage, mode: "source", nextCursor: null,
      coverage: { basis: "stored_text", indexedFiles: 6, storedTextFiles: 4, storedTextBytes: 100 },
      items: [{
        ...file,
        location: { startOffset: 22, endOffset: 25, startLine: 8, endLine: 8, startColumn: 5, endColumn: 8 },
        snippet: { text: "😀 😀 tail", startOffset: 20 },
      }],
    } satisfies SearchPage;
    const request = { ...input, mode: "source", query: " 😀" } satisfies SearchRequest;
    const fetcher = respond(page);
    expect(await fetchRepositorySearch(request, signal, fetcher)).toEqual({ ok: true, value: page });
    const query = new URL(String(fetcher.mock.calls[0][0]), "https://example.invalid").searchParams;
    expect(query.get("q")).toBe(" 😀");
    expect(query.has("analysisRunId")).toBe(false);
    expect(await fetchRepositorySearch(request, signal, respond({ ...page, items: [{ ...page.items[0], snippet: { text: "unrelated", startOffset: 20 } }] })))
      .toMatchObject({ code: "invalid_response" });
  });

  it("matches backend scalar-count and control-character rules", () => {
    expect(validateSearchQuery("path", "😀".repeat(128))).toBeNull();
    expect(validateSearchQuery("path", "😀".repeat(129))).toBeTruthy();
    expect(validateSearchQuery("source", "😀")).toBeTruthy();
    expect(validateSearchQuery("source", "a ")).toBeNull();
    for (const query of [" ", "ab\n", "a\u0085b", "a\u2028b", "a\ud800b"]) {
      expect(validateSearchQuery("symbol", query)).toBeTruthy();
    }
  });

  it.each([
    { repositoryId: "invalid" }, { snapshotId: "" }, { directory: "src/../tests" }, { directory: "/src" },
    { language: "Type\tScript" }, { cursor: "bad cursor" }, { limit: 21 },
  ])("rejects invalid request fields before fetching %j", async (override) => {
    const fetcher = respond(pathPage);
    expect(await fetchRepositorySearch({ ...input, ...override }, signal, fetcher)).toMatchObject({ code: "invalid_request" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects directories that exceed the encoded URL budget", async () => {
    const fetcher = respond(pathPage);
    expect(await fetchRepositorySearch({ ...input, directory: "界".repeat(1024) }, signal, fetcher))
      .toMatchObject({ code: "invalid_request" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { repositoryId: fileId }, { snapshotId: fileId }, { analysisRunId: runId }, { mode: "source" },
    { filters: { directory: "lib", language: null } }, { coverage: { basis: "indexed_files", indexedFiles: -1 } },
    { items: [{ ...file, path: "../secret" }] }, { items: [] }, { nextCursor: "invalid cursor" },
  ])("rejects invalid or mismatched response fields %j", async (override) => {
    expect(await fetchRepositorySearch(input, signal, respond({ ...pathPage, ...override }))).toMatchObject({ code: "invalid_response" });
  });

  it("preserves safe API codes and handles malformed JSON and network errors", async () => {
    const response = respond({ error: { code: "capacity_exceeded", message: "untrusted body" } }, 429);
    expect(await fetchRepositorySearch(input, signal, response)).toEqual({
      ok: false, code: "capacity_exceeded", message: "Search is busy. Please try again shortly.",
    });
    expect(await fetchRepositorySearch(input, signal, vi.fn<typeof fetch>().mockResolvedValue(new Response("not JSON"))))
      .toMatchObject({ code: "invalid_response" });
    expect(await fetchRepositorySearch(input, signal, vi.fn<typeof fetch>().mockRejectedValue(new Error("socket"))))
      .toMatchObject({ code: "network_error" });
  });

  it("honors abort before calling fetch and ignores a body that resolves after abort", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue({
      ok: true, json: async () => { controller.abort(); return pathPage; },
    } as Response);
    expect(await fetchRepositorySearch(input, controller.signal, fetcher)).toMatchObject({ code: "aborted" });
    expect(await fetchRepositorySearch(input, controller.signal, fetcher)).toMatchObject({ code: "aborted" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
