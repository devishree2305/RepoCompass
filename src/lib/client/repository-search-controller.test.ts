import { describe, expect, it, vi } from "vitest";
import { createRepositorySearchController } from "./repository-search-controller";
import type { ClientApiResult } from "./repositories";
import type { PathSearchItem, SearchPage, SearchRequest, SourceSearchItem, SymbolSearchItem } from "./repository-search";

const scope = { repositoryId: "repository", snapshotId: "snapshot", analysisRunId: "published" };
const file: PathSearchItem = {
  fileId: "file-a", path: "src/foo.ts", language: "TypeScript", extension: ".ts",
  fileType: "source", sizeBytes: 50, isEntryPoint: false,
};
const anotherFile = { ...file, fileId: "file-b", path: "src/bar.ts" };
const pageScope = {
  repositoryId: scope.repositoryId, snapshotId: scope.snapshotId, commitSha: null,
  filters: { directory: null, language: null },
};
const position = { offset: 0, line: 1, column: 1 };
const symbol = { ...file, symbolId: "symbol-a", name: "foo", kind: "function", range: { start: position, end: position } };
const source = {
  ...file,
  location: { startOffset: 0, endOffset: 3, startColumn: 1, endColumn: 4, startLine: 1, endLine: 1 },
  snippet: { text: "foo", startOffset: 0 },
};

type Result = ClientApiResult<SearchPage>;
const failed: Result = { ok: false, code: "service_unavailable", message: "Temporary error" };
const pathPage = (items: PathSearchItem[] = [file], nextCursor: string | null = null): Result => ({
  ok: true, value: {
    ...pageScope, mode: "path", analysisRunId: null, coverage: { basis: "indexed_files", indexedFiles: 2 },
    items, nextCursor,
  },
});
const symbolPage = (items: SymbolSearchItem[], nextCursor: string | null = null): Result => ({
  ok: true, value: {
    ...pageScope, mode: "symbol", analysisRunId: scope.analysisRunId,
    coverage: {
      basis: "published_symbols", status: "succeeded", complete: true, indexedFiles: 2, totalFiles: 2,
      analyzedFiles: 2, skippedFiles: 0, reasons: [], reasonsTruncated: false,
    },
    items, nextCursor,
  },
});
const sourcePage = (items: SourceSearchItem[], nextCursor: string | null = null): Result => ({
  ok: true, value: {
    ...pageScope, mode: "source", analysisRunId: null,
    coverage: { basis: "stored_text", indexedFiles: 2, storedTextFiles: 2, storedTextBytes: 100 },
    items, nextCursor,
  },
});

function deferred() {
  let resolve: (result: Result) => void = () => { throw new Error("No active promise"); };
  const promise = new Promise<Result>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(initialScope = scope) {
  const search = vi.fn<(request: SearchRequest, signal: AbortSignal) => Promise<Result>>();
  const onChange = vi.fn();
  const controller = createRepositorySearchController({ initialScope, search, onChange });
  return { controller, search, onChange };
}

describe("repository search controller", () => {
  it("requires explicit submission and pins the draft and filters", async () => {
    const { controller, search } = setup();
    search.mockResolvedValue(pathPage());
    controller.setQuery("foo");
    controller.setFilters({ language: "TypeScript", directory: "src" });
    expect(search).not.toHaveBeenCalled();
    await controller.submit();
    expect(search).toHaveBeenCalledExactlyOnceWith({
      repositoryId: scope.repositoryId, snapshotId: scope.snapshotId, mode: "path",
      query: "foo", language: "TypeScript", directory: "src",
    }, expect.any(AbortSignal));
    expect(controller.getState().page?.items).toEqual([file]);
  });

  it("blocks invalid Source queries and Symbol requests without a published run", () => {
    const { controller, search } = setup({ ...scope, analysisRunId: "" });
    controller.setMode("source");
    controller.setQuery("a");
    controller.submit();
    expect(controller.getState().error?.code).toBe("invalid_request");
    controller.setMode("symbol");
    controller.submit();
    expect(controller.getState().error?.code).toBe("scope_unavailable");
    expect(search).not.toHaveBeenCalled();
  });

  it("retries an initial failure, locks continuation, and retries the same failed cursor", async () => {
    const { controller, search } = setup();
    const next = deferred();
    search.mockResolvedValueOnce(failed).mockResolvedValueOnce(pathPage([file, file], "cursor1"))
      .mockReturnValueOnce(next.promise).mockResolvedValueOnce(pathPage([file, anotherFile]));
    controller.setQuery("foo");
    await controller.submit();
    expect(controller.getState()).toMatchObject({ page: null, canRetry: true });
    await controller.retry();
    expect(search.mock.calls[1][0]).toEqual(search.mock.calls[0][0]);
    expect(controller.getState().page?.items).toEqual([file]);
    const continuation = controller.loadMore();
    expect(controller.getState().pending).toBe("continuation");
    expect(controller.loadMore()).toBeUndefined();
    expect(controller.retry()).toBeUndefined();
    expect(search).toHaveBeenCalledTimes(3);
    next.resolve(failed);
    await continuation;
    expect(controller.getState()).toMatchObject({ page: { items: [file], nextCursor: "cursor1" }, canRetry: true });
    expect(controller.loadMore()).toBeUndefined();
    await controller.retry();
    expect(search.mock.calls[3][0]).toEqual(search.mock.calls[2][0]);
    expect(controller.getState()).toMatchObject({ page: { items: [file, anotherFile], nextCursor: null }, canRetry: false });
  });

  it("drops a late continuation when the same query is explicitly submitted again", async () => {
    const { controller, search, onChange } = setup();
    const continuation = deferred();
    search.mockResolvedValueOnce(pathPage([file], "old-cursor"))
      .mockReturnValueOnce(continuation.promise)
      .mockResolvedValueOnce(pathPage([anotherFile], "fresh-cursor"));
    controller.setQuery("foo");
    await controller.submit();
    const older = controller.loadMore();
    await controller.submit();

    expect(search.mock.calls[1][0].cursor).toBe("old-cursor");
    expect(search.mock.calls[1][1].aborted).toBe(true);
    expect(search.mock.calls[2][0].cursor).toBeUndefined();
    const fresh = controller.getState();
    const updateCount = onChange.mock.calls.length;
    continuation.resolve(pathPage([file], "stale-cursor"));
    await older;

    expect(controller.getState()).toBe(fresh);
    expect(fresh.page).toMatchObject({ items: [anotherFile], nextCursor: "fresh-cursor" });
    expect(onChange).toHaveBeenCalledTimes(updateCount);
    controller.dispose();
  });

  it("keeps distinct symbols in a file, deduplicates by symbol ID, and stops a cursor cycle", async () => {
    const { controller, search } = setup();
    const other = { ...symbol, symbolId: "symbol-b" };
    search.mockResolvedValueOnce(symbolPage([symbol], "first"))
      .mockResolvedValueOnce(symbolPage([other, symbol], "second"))
      .mockResolvedValueOnce(symbolPage([other], "first"));
    controller.setMode("symbol");
    controller.setQuery("foo");
    await controller.submit();
    expect(search.mock.calls[0][0]).toMatchObject({ analysisRunId: scope.analysisRunId });
    await controller.loadMore();
    await controller.loadMore();
    expect(controller.getState()).toMatchObject({
      page: { items: [symbol, other], nextCursor: null }, error: { code: "repeated_cursor" }, canRetry: false,
    });
    expect(controller.loadMore()).toBeUndefined();
  });

  it("deduplicates Source evidence by file, including across pages", async () => {
    const { controller, search } = setup();
    const other = { ...source, fileId: anotherFile.fileId, path: anotherFile.path };
    search.mockResolvedValueOnce(sourcePage([source], "next")).mockResolvedValueOnce(sourcePage([source, other]));
    controller.setMode("source");
    controller.setQuery("foo");
    await controller.submit();
    await controller.loadMore();
    expect(controller.getState().page?.items).toEqual([source, other]);
    expect(search.mock.calls[1][0]).not.toHaveProperty("analysisRunId");
  });

  it.each(["path", "source"] as const)("preserves in-flight %s pages through a run change", async (mode) => {
    const { controller, search } = setup();
    const pending = deferred();
    search.mockReturnValueOnce(pending.promise);
    controller.setMode(mode);
    controller.setQuery("foo");
    const run = controller.submit();
    controller.setScope({ ...scope, analysisRunId: "different" });
    expect(search.mock.calls[0][1].aborted).toBe(false);
    pending.resolve(mode === "path" ? pathPage() : sourcePage([source]));
    await run;
    expect(controller.getState().page?.mode).toBe(mode);
  });

  it("invalidates Symbol search on run changes and ignores a late response during the replacement", async () => {
    const { controller, search } = setup();
    const old = deferred();
    const next = deferred();
    search.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    controller.setMode("symbol");
    controller.setQuery("foo");
    const previousSearch = controller.submit();
    controller.setScope({ ...scope, analysisRunId: "different" });
    expect(search.mock.calls[0][1].aborted).toBe(true);
    expect(controller.getState()).toMatchObject({ page: null, submitted: null, pending: null, draft: { query: "foo" } });
    const nextSearch = controller.submit();
    expect(search.mock.calls[1][0]).toMatchObject({ analysisRunId: "different" });
    old.resolve(symbolPage([symbol]));
    await previousSearch;
    expect(controller.getState()).toMatchObject({ page: null, pending: "initial" });
    next.resolve(failed);
    await nextSearch;
    expect(controller.getState().error).toEqual(failed);
  });

  it.each([{ snapshotId: "other" }, { repositoryId: "other" }])("clears results, cursor, and retry on scope change %j", async (change) => {
    const { controller, search } = setup();
    search.mockResolvedValueOnce(pathPage([file], "cursor")).mockResolvedValueOnce(failed);
    controller.setQuery("foo");
    controller.setFilters({ directory: "src" });
    await controller.submit();
    await controller.loadMore();
    expect(controller.getState().canRetry).toBe(true);
    controller.setScope({ ...scope, ...change });
    expect(controller.getState()).toMatchObject({
      page: null, submitted: null, canRetry: false, error: null, draft: { query: "foo", directory: null },
    });
    expect(controller.retry()).toBeUndefined();
    expect(controller.loadMore()).toBeUndefined();
  });

  it("clears state on edits and reset, and cancels requests on demand or disposal", async () => {
    const { controller, search, onChange } = setup();
    const old = deferred();
    search.mockResolvedValueOnce(pathPage([file], "cursor")).mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(pathPage()).mockReturnValueOnce(old.promise);
    controller.setQuery("foo");
    await controller.submit();
    const continuation = controller.loadMore();
    controller.cancel();
    expect(search.mock.calls[1][1].aborted).toBe(true);
    expect(controller.getState()).toMatchObject({ pending: null, page: { items: [file], nextCursor: "cursor" } });
    controller.setFilters({ language: "TypeScript" });
    expect(controller.getState()).toMatchObject({ submitted: null, page: null, error: null });
    await controller.submit();
    controller.clear();
    expect(controller.getState()).toMatchObject({ draft: { mode: "path", query: "", language: null, directory: null }, page: null });

    controller.setQuery("bar");
    const pending = controller.submit();
    controller.dispose();
    expect(search.mock.calls[3][1].aborted).toBe(true);
    const calls = onChange.mock.calls.length;
    old.resolve(pathPage([anotherFile]));
    await Promise.all([continuation, pending]);
    expect(onChange).toHaveBeenCalledTimes(calls);
  });

  it("invalidates an active search when the draft query changes without submitting the edit", async () => {
    const { controller, search } = setup();
    const pending = deferred();
    search.mockReturnValueOnce(pending.promise);
    controller.setQuery("foo");
    const request = controller.submit();
    controller.setQuery("bar");
    expect(search.mock.calls[0][1].aborted).toBe(true);
    pending.resolve(pathPage());
    await request;
    expect(search).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ page: null, submitted: null, draft: { query: "bar" } });
  });
});
