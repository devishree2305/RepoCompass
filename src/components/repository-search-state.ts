import type { FileNode, PinnedFile } from "../lib/client/file-explorer";
import type { SearchPage, SearchRequest, SourceSearchItem, SymbolSearchItem } from "../lib/client/repository-search";
import type { RepositorySearchState, SearchScope } from "../lib/client/repository-search-controller";

export interface EvidenceRange { start: number; end: number }
export type SearchPane = "results" | "source";

export interface SearchSelection {
  request: SearchRequest;
  id: string;
  file: FileNode;
  pin: PinnedFile;
  range: EvidenceRange | null;
}

export interface SearchNavigation {
  pane: SearchPane;
  selection: SearchSelection | null;
}

export interface PaginationFocusAnchor {
  request: SearchRequest;
  page: SearchPage;
  pane: SearchPane;
}

export function paginationFocusTarget(
  anchor: PaginationFocusAnchor | null,
  state: RepositorySearchState,
  active: boolean,
  pane: SearchPane,
  ownsFocus: boolean,
): "discard" | "wait" | "heading" | number {
  if (!anchor || !ownsFocus || !active || pane !== anchor.pane || state.submitted !== anchor.request) return "discard";
  if (state.pending === "continuation") return "wait";

  const { page } = state;
  if (state.pending || state.error || !page || page === anchor.page || page.nextCursor !== null) return "discard";

  // The controller appends unique results after the existing ones.
  return page.items.length > anchor.page.items.length ? anchor.page.items.length : "heading";
}

export function requestMatchesScope(request: SearchRequest, scope: SearchScope) {
  return request.repositoryId === scope.repositoryId && request.snapshotId === scope.snapshotId &&
    (request.mode !== "symbol" || request.analysisRunId === scope.analysisRunId);
}

export function searchSelection(page: SearchPage, index: number, request: SearchRequest): SearchSelection | null {
  if (page.mode !== request.mode || page.repositoryId !== request.repositoryId.toLowerCase() ||
      page.snapshotId !== request.snapshotId.toLowerCase() || page.analysisRunId !== (request.analysisRunId?.toLowerCase() ?? null)) return null;
  const item = page.items[index];
  if (!item) return null;

  const range = page.mode === "symbol" ? symbolRange(page.items[index]) :
    page.mode === "source" ? sourceRange(page.items[index]) : null;
  const { fileId, path, language, extension, fileType, sizeBytes, isEntryPoint } = item;
  return {
    request,
    id: page.mode === "symbol" ? page.items[index].symbolId : fileId,
    file: { type: "file", fileId, path, name: fileName(path), language, extension, fileType, sizeBytes, isEntryPoint },
    pin: { repositoryId: page.repositoryId, snapshotId: page.snapshotId, fileId, path },
    range,
  };
}

export function fileName(path: string) { return path.slice(path.lastIndexOf("/") + 1); }

function symbolRange(item: SymbolSearchItem): EvidenceRange {
  return { start: item.range.start.offset, end: item.range.end.offset };
}

function sourceRange(item: SourceSearchItem): EvidenceRange {
  return { start: item.location.startOffset, end: item.location.endOffset };
}

export function visibleSearchNavigation(navigation: SearchNavigation, request: SearchRequest | null): SearchNavigation {
  return navigation.selection && navigation.selection.request !== request
    ? { pane: "results", selection: null }
    : navigation;
}

export function selectSearchResult(selection: SearchSelection): SearchNavigation {
  return { pane: "source", selection };
}

export function verifiedEvidence(range: EvidenceRange | null, content: string): EvidenceRange | null {
  if (!range || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
      range.start < 0 || range.end <= range.start || range.end > content.length) return null;
  // A UTF-16 offset may span astral characters, but cannot split a surrogate pair.
  const splitsPair = (offset: number) =>
    /[\uD800-\uDBFF]/.test(content.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(content.charAt(offset));
  return splitsPair(range.start) || splitsPair(range.end) ? null : range;
}

export function snippetMatch(item: SourceSearchItem, query: string): EvidenceRange | null {
  if (!query) return null;
  const range = verifiedEvidence({
    start: item.location.startOffset - item.snippet.startOffset,
    end: item.location.endOffset - item.snippet.startOffset,
  }, item.snippet.text);
  return range && item.snippet.text.slice(range.start, range.end) === query ? range : null;
}
