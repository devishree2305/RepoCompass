import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RepositorySearchView } from "./repository-search";
import {
  paginationFocusTarget, requestMatchesScope, searchSelection, selectSearchResult, snippetMatch, verifiedEvidence, visibleSearchNavigation,
} from "./repository-search-state";
import type { AnalysisRun, AnalysisStatus } from "../lib/client/analysis-explorer";
import { createFileExplorerController, type FileContent } from "../lib/client/file-explorer";
import type { PathSearchItem, SearchPage, SearchRequest } from "../lib/client/repository-search";
import {
  createRepositorySearchController, initialRepositorySearchState, type RepositorySearchState,
} from "../lib/client/repository-search-controller";

const repositoryId = "a0000000-0000-4000-8000-000000000001";
const snapshotId = "a0000000-0000-4000-8000-000000000002";
const runId = "a0000000-0000-4000-8000-000000000003";
const fileId = "a0000000-0000-4000-8000-000000000004";
const symbolId = "a0000000-0000-4000-8000-000000000005";
const scope = { repositoryId, snapshotId, analysisRunId: runId };
const file = { fileId, path: "src/internal/<script>.ts", language: "TypeScript", extension: ".ts", fileType: "source", sizeBytes: 64, isEntryPoint: true } satisfies PathSearchItem;
const snapshot = { id: snapshotId, commitSha: null, finishedAt: "2026-12-14", fileCount: 8 };
const request = { repositoryId, snapshotId, mode: "path", query: "<script>", directory: "src", language: "TypeScript" } satisfies SearchRequest;
const pathPage = {
  repositoryId, snapshotId, commitSha: null, analysisRunId: null, mode: "path",
  filters: { directory: "src", language: "TypeScript" }, nextCursor: null, items: [file],
  coverage: { basis: "indexed_files", indexedFiles: 8 },
} satisfies SearchPage;
const content = 'const penguin = "🐧";\r\nconst main = 1;\u2028const next = 2;';
const start = content.indexOf("main");
const range = { start, end: start + 4 };
const sourceFile = { repositoryId, snapshot, file: { ...file, type: "file", name: "<script>.ts", content } } satisfies FileContent;
const sourceRequest = { ...request, mode: "source", query: "main" } satisfies SearchRequest;
const sourcePage = {
  ...pathPage, mode: "source",
  coverage: { basis: "stored_text", indexedFiles: 8, storedTextFiles: 5, storedTextBytes: 1000 },
  items: [{
    ...file, location: { startOffset: start, endOffset: start + 4, startLine: 2, endLine: 2, startColumn: 7, endColumn: 11 },
    snippet: { text: "const main = <img>", startOffset: start - 6 },
  }],
} satisfies SearchPage;
const symbolPage = {
  ...pathPage, mode: "symbol", analysisRunId: runId,
  coverage: {
    basis: "published_symbols", status: "partial", complete: false,
    indexedFiles: 8, totalFiles: 5, analyzedFiles: 4, skippedFiles: 1, reasons: ["Skipped <img>"], reasonsTruncated: true,
  },
  items: [{
    ...file, symbolId, name: "<script>", kind: "function",
    range: { start: { offset: start, line: 2, column: 7 }, end: { offset: start + 4, line: 2, column: 11 } },
  }],
} satisfies SearchPage;
const symbolRequest = { ...request, mode: "symbol", analysisRunId: runId } satisfies SearchRequest;
const published = { id: runId, status: "partial", pipelineVersion: "js-ts" } as AnalysisRun;
const running = { ...published, id: fileId, status: "running" } as AnalysisRun;
const analysisStatus: AnalysisStatus = {
  repositoryId, snapshot, recommendedPublishedRunId: runId, state: "running", currentRun: running,
  runs: [published, running], runCount: 2, runsTruncated: false,
};
const noop = () => undefined;

function render(overrides: Partial<Parameters<typeof RepositorySearchView>[0]> = {}, state: Partial<RepositorySearchState> = {}) {
  return renderToStaticMarkup(createElement(RepositorySearchView, {
    search: {
      state: { ...initialRepositorySearchState(), ...state },
      setMode: noop, setQuery: noop, setFilters: noop, submit: noop, clear: noop, retry: noop, loadMore: noop,
    },
    analysis: { run: null, status: null, statusError: "", selectRun: noop, retryStatus: noop },
    navigation: { pane: "results", selection: null },
    preview: { phase: "loading" }, onOpen: noop, onPane: noop, onRetryFile: noop, active: true,
    ...overrides,
  }));
}

describe("Search workspace rendering", () => {
  it("offers the three labeled modes, filters, explicit search, and initial source state", () => {
    const markup = render();
    expect(markup.match(/type="radio"/g)).toHaveLength(3);
    for (const text of ["Path search", "Symbol", "Source", "ASCII letters", "Clear", "Submit a search", "Select a result"]) {
      expect(markup).toContain(text);
    }
    expect(markup).toContain('<option value="TypeScript">TypeScript</option>');
    expect(markup).toContain('placeholder="All directories"');
    expect(markup).toContain('type="submit">Search');
  });

  it("keeps Path and Source available and explains missing published analysis in Symbol mode", () => {
    const draft = initialRepositorySearchState().draft;
    const missing = render({}, { draft: { ...draft, mode: "symbol" } });
    expect(missing).toContain("requires a published analysis run");
    expect(missing).toContain('type="submit" disabled="">Search');
    const source = render({}, { draft: { ...draft, mode: "source" } });
    expect(source).toContain("at least two Unicode code points");
    expect(source).toContain("exact case");
    expect(source).toContain("first match per stored file");
    expect(source).toContain('type="submit">Search');
  });

  it("uses the shared published analysis run and shows partial coverage on an empty Symbol page", () => {
    const draft = { ...initialRepositorySearchState().draft, mode: "symbol" as const };
    const markup = render({
      analysis: { run: published, status: analysisStatus, statusError: "", selectRun: noop, retryStatus: noop },
    }, { draft, submitted: symbolRequest, page: { ...symbolPage, items: [] } });
    expect(markup).toContain("Published analysis run");
    expect(markup).toContain('value="' + runId + '" selected=""');
    expect(markup).not.toContain('value="' + running.id + '"');
    expect(markup).toContain("Partial analysis coverage");
    expect(markup).toContain("4 of 5 files analyzed");
    expect(markup).toContain("Skipped &lt;img&gt;");
    expect(markup).toContain("Some coverage reasons are omitted");
    expect(markup).toContain("No matches for this search");
    expect(markup).not.toContain("Load more");
  });

  it("announces invalid input, capacity errors, and separate initial and continuation states", () => {
    const invalid = render({}, { error: { ok: false, code: "invalid_request", message: "Enter a search query." } });
    expect(invalid).toContain('aria-invalid="true"');
    expect(invalid).toContain('role="alert"');
    expect(render({}, { pending: "initial" })).toContain("Searching snapshot");
    const page = { ...pathPage, nextCursor: "next" };
    expect(render({}, { submitted: request, page, pending: "continuation" })).toContain("Loading more results");
    const failure = { ok: false, code: "capacity_exceeded", message: "Search is busy." } as const;
    expect(render({}, { error: failure, canRetry: true })).toContain("Retry search");
    expect(render({}, { submitted: request, page, error: failure, canRetry: true })).toContain("Retry loading more");
    expect(render({}, { submitted: request, page })).toContain("Load more");
  });

  it("marks the selected row and renders untrusted paths, symbols, and snippets as text", () => {
    const markup = render({
      navigation: selectSearchResult(searchSelection(sourcePage, 0, sourceRequest)!),
    }, { submitted: sourceRequest, page: sourcePage });
    expect(markup).toContain('aria-current="true"');
    expect(markup).toContain("5 of 8 indexed files");
    expect(markup).toContain("<mark>main</mark>");
    expect(markup).toContain("Line 2");
    expect(markup).toContain("&lt;img&gt;");
    expect(markup).toContain("src/internal/&lt;script&gt;.ts");
    expect(markup).not.toMatch(/<(?:script|img)[\s>]/);
    const symbol = render({}, { submitted: symbolRequest, page: symbolPage });
    expect(symbol).toContain("&lt;script&gt;");
    expect(symbol).toContain("function · line 2, column 7");
    expect(symbol).not.toMatch(/<script[\s>]/);
  });

  it("shows the pinned file identity in loading and error states before content is available", () => {
    const navigation = selectSearchResult(searchSelection(pathPage, 0, request)!);
    const state = { submitted: request, page: pathPage };
    const loading = render({ navigation }, state);
    expect(loading).toContain("Loading file content");
    expect(loading).toContain("&lt;script&gt;.ts");
    const error = render({ navigation, preview: { phase: "error", message: "File temporarily unavailable." } }, state);
    expect(error).toContain("File temporarily unavailable.");
    expect(error).toContain("Retry file");
  });

  it("highlights evidence alongside syntax and line numbers while preserving Unicode and CRLF offsets", () => {
    const navigation = selectSearchResult(searchSelection(sourcePage, 0, sourceRequest)!);
    const preview = { phase: "ready", content: sourceFile } as const;
    const markup = render({ navigation, preview }, { submitted: sourceRequest, page: sourcePage });
    expect(markup).toContain("source-code-highlighted");
    expect(markup).toContain('class="symbol-range-highlight">main</mark>');
    expect(markup).toContain('class="line-number" aria-hidden="true">3</span>');
    expect(markup).toContain("🐧");
    const invalid = render({ navigation: { ...navigation, selection: { ...navigation.selection!, range: { start, end: 400 } } }, preview });
    expect(invalid).toContain("returned evidence range is invalid");
    expect(invalid).not.toContain('class="symbol-range-highlight"');
    const mismatched = render({
      navigation,
      preview: { phase: "ready", content: { ...sourceFile, file: { ...sourceFile.file, content: content.replace("main", "name") } } },
    });
    expect(mismatched).toContain("returned evidence range is invalid");
    expect(mismatched).not.toContain('class="symbol-range-highlight"');
    const path = render({ navigation: selectSearchResult(searchSelection(pathPage, 0, request)!), preview });
    expect(path).not.toContain("returned evidence range");
    expect(path).not.toContain('class="symbol-range-highlight"');
  });
});

describe("final-page pagination focus", () => {
  const firstPage: SearchPage = { ...pathPage, nextCursor: "next" };
  const anchor = { request, page: firstPage, pane: "results" as const };
  const before = { ...initialRepositorySearchState(), submitted: request, page: firstPage };
  const appended = { ...file, fileId: runId, path: "src/next.ts" };
  const finalState = { ...before, page: { ...pathPage, items: [file, appended] } };

  it("keeps the loading control focusable and targets the first appended final-page result", () => {
    const pending = { ...before, pending: "continuation" as const };
    expect(render({}, pending)).toMatch(/class="button button-secondary search-load-more" aria-disabled="true"/);
    expect(render({}, pending)).not.toMatch(/search-load-more" disabled/);
    expect(paginationFocusTarget(anchor, pending, true, "results", true)).toBe("wait");
    expect(paginationFocusTarget(anchor, finalState, true, "results", true)).toBe(1);
  });

  it("targets the stable Results heading when a final page only contains duplicates", () => {
    const duplicateOnly = { ...before, page: pathPage };
    expect(paginationFocusTarget(anchor, duplicateOnly, true, "results", true)).toBe("heading");
    expect(render({}, duplicateOnly)).toMatch(/<h2\b[^>]*tabindex="-1">Results<\/h2>/i);
  });

  it("discards the handoff when focus moves, a pane changes, or the workspace is hidden", () => {
    const pending = { ...before, pending: "continuation" as const };
    expect(paginationFocusTarget(anchor, pending, true, "results", false)).toBe("discard");
    expect(paginationFocusTarget(null, finalState, true, "results", true)).toBe("discard");
    expect(paginationFocusTarget(anchor, finalState, true, "results", false)).toBe("discard");
    expect(paginationFocusTarget(anchor, finalState, true, "source", true)).toBe("discard");
    expect(paginationFocusTarget(anchor, finalState, false, "results", true)).toBe("discard");
  });

  it("leaves focus in place after a failed or cancelled continuation", () => {
    const error = { ok: false as const, code: "service_unavailable", message: "Temporary error." };
    const failed = { ...before, error, canRetry: true };
    expect(render({}, failed)).toContain("Retry loading more");
    expect(paginationFocusTarget(anchor, failed, true, "results", true)).toBe("discard");
    expect(paginationFocusTarget(anchor, before, true, "results", true)).toBe("discard");
  });

  it("discards the handoff for another submission, a nonfinal page, or a cursor failure", () => {
    expect(paginationFocusTarget(anchor, { ...finalState, submitted: { ...request } }, true, "results", true)).toBe("discard");
    expect(paginationFocusTarget(anchor, { ...finalState, page: { ...pathPage, nextCursor: "another" } }, true, "results", true)).toBe("discard");
    const error = { ok: false as const, code: "repeated_cursor", message: "Repeated cursor." };
    expect(paginationFocusTarget(anchor, { ...finalState, error }, true, "results", true)).toBe("discard");
  });
});

describe("Search navigation integration", () => {
  it("retains the submitted query and loaded results while projecting Results and Source views", async () => {
    const search = vi.fn().mockResolvedValue({ ok: true, value: pathPage });
    const controller = createRepositorySearchController({ initialScope: scope, onChange: noop, search });
    controller.setQuery(request.query);
    controller.setFilters({ directory: request.directory, language: request.language });
    await controller.submit();
    const state = controller.getState();
    const selected = selectSearchResult(searchSelection(state.page!, 0, state.submitted!)!);
    expect(selected.pane).toBe("source");
    const source = render({ navigation: selected }, state);
    expect(source).toMatch(/aria-pressed="true"[^>]*>Source<\/button>/);
    const results = render({ navigation: { ...selected, pane: "results" } }, state);
    expect(results).toMatch(/aria-pressed="true"[^>]*>Results<\/button>/);
    expect(results).toContain('aria-current="true"');
    expect(results).toContain('value="&lt;script&gt;"');
    expect(results).toContain('value="src"');
    expect(results).toContain('value="TypeScript" selected=""');
    expect(search).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("opens a result below a closed directory using the existing file controller and all four pins", async () => {
    const fetchTree = vi.fn().mockResolvedValue({
      ok: true, value: { repositoryId, snapshot, path: "", children: [], nextCursor: null },
    });
    const fetchContent = vi.fn().mockResolvedValue({ ok: true, value: sourceFile });
    const tree = createFileExplorerController({ repositoryId, fetchTree, fetchContent, onChange: noop });
    tree.start();
    await Promise.resolve();
    const result = searchSelection(sourcePage, 0, sourceRequest)!;
    expect(result.range).toEqual(range);
    const signal = new AbortController().signal;
    expect(await tree.readPinnedFile(result.pin, signal)).toEqual({ ok: true, value: sourceFile });
    expect(fetchContent).toHaveBeenCalledExactlyOnceWith(repositoryId, fileId, snapshotId, signal);
    expect(fetchTree).toHaveBeenCalledTimes(1);
    expect(tree.getState().selectedFile).toBeNull();

    expect(await tree.readPinnedFile({ ...result.pin, repositoryId: fileId }, signal)).toMatchObject({ code: "invalid_request" });
    expect(await tree.readPinnedFile({ ...result.pin, snapshotId: fileId }, signal)).toMatchObject({ code: "invalid_request" });
    expect(fetchContent).toHaveBeenCalledTimes(1);
    expect(await tree.readPinnedFile({ ...result.pin, path: "src/wrong.ts" }, signal)).toMatchObject({ code: "invalid_response" });
    expect(await tree.readPinnedFile({ ...result.pin, fileId: runId }, signal)).toMatchObject({ code: "invalid_response" });
    // The existing Code and Dependency navigation still sets the explorer selection.
    tree.selectFileById(fileId, file.path);
    expect(tree.getState().content.phase).toBe("loading");
    await vi.waitFor(() => expect(tree.getState().selectedFile?.path).toBe(file.path));
    expect(tree.getState().content.value?.file.content).toBe(content);
    tree.dispose();
  });

  it("rejects stale preview responses after caller cancellation or snapshot replacement", async () => {
    let resolve!: (value: { ok: true; value: FileContent }) => void;
    const pending = new Promise<{ ok: true; value: FileContent }>((done) => { resolve = done; });
    const fetchTree = vi.fn().mockResolvedValue({
      ok: true, value: { repositoryId, snapshot, path: "", children: [], nextCursor: null },
    });
    const tree = createFileExplorerController({ repositoryId, fetchTree, fetchContent: () => pending, onChange: noop });
    const pin = searchSelection(pathPage, 0, request)!.pin;
    tree.start();
    await Promise.resolve();

    const abort = new AbortController();
    const cancelled = tree.readPinnedFile(pin, abort.signal);
    const stale = tree.readPinnedFile(pin, new AbortController().signal);
    abort.abort();
    tree.switchSnapshot(fileId);
    resolve({ ok: true, value: sourceFile });
    await expect(cancelled).resolves.toMatchObject({ code: "aborted" });
    await expect(stale).resolves.toMatchObject({ code: "aborted" });
    tree.dispose();
  });

  it("invalidates mismatched selections and never reuses evidence for another submission", () => {
    expect(searchSelection({ ...symbolPage, analysisRunId: fileId }, 0, symbolRequest)).toBeNull();
    const selection = searchSelection(symbolPage, 0, symbolRequest)!;
    expect(selection.range).toEqual(range);
    const navigation = selectSearchResult(selection);
    expect(requestMatchesScope(symbolRequest, { ...scope, analysisRunId: null })).toBe(false);
    expect(requestMatchesScope(sourceRequest, { ...scope, analysisRunId: null })).toBe(true);
    expect(requestMatchesScope(request, { ...scope, snapshotId: null })).toBe(false);
    expect(requestMatchesScope(request, { ...scope, repositoryId: fileId })).toBe(false);
    expect(visibleSearchNavigation(navigation, { ...symbolRequest })).toEqual({ pane: "results", selection: null });
    expect(visibleSearchNavigation(navigation, symbolRequest)).toBe(navigation);
  });

  it("rejects invalid and clipped ranges and only marks a reliably located snippet match", () => {
    for (const invalidRange of [
      { start: -1, end: 2 }, { start: 1, end: 1 }, { start: 1.5, end: 2 },
      { start: 3, end: 9 }, { start: 2, end: 3 }, { start: 1, end: 2 },
    ]) expect(verifiedEvidence(invalidRange, "a😀b")).toBeNull();
    expect(verifiedEvidence({ start: 1, end: 3 }, "a😀b")).toEqual({ start: 1, end: 3 });
    expect(snippetMatch(sourcePage.items[0], "main")).toEqual({ start: 6, end: 10 });
    expect(snippetMatch(sourcePage.items[0], "const")).toBeNull();
  });
});
