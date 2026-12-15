import { isSafeRelativePath } from "./file-explorer";
import type { ClientApiResult } from "./repositories";

export type SearchMode = "path" | "symbol" | "source";

export interface SearchFilters {
  language?: string | null;
  directory?: string | null;
}

export type SearchRequest = SearchFilters & {
  repositoryId: string;
  snapshotId: string;
  query: string;
  cursor?: string | null;
  limit?: number;
} & (
  | { mode: "symbol"; analysisRunId: string }
  | { mode: "path" | "source"; analysisRunId?: never }
);

export interface PathSearchItem {
  fileId: string;
  path: string;
  language: string | null;
  extension: string | null;
  fileType: "source" | "config" | "documentation" | "other";
  sizeBytes: number;
  isEntryPoint: boolean;
}

interface SearchPosition { offset: number; line: number; column: number }

export interface SymbolSearchItem extends PathSearchItem {
  symbolId: string;
  name: string;
  kind: string;
  range: { start: SearchPosition; end: SearchPosition };
}

export interface SourceSearchItem extends PathSearchItem {
  location: {
    startOffset: number; endOffset: number;
    startLine: number; endLine: number;
    startColumn: number; endColumn: number;
  };
  snippet: { text: string; startOffset: number };
}

export interface PathSearchCoverage { basis: "indexed_files"; indexedFiles: number }
export interface SymbolSearchCoverage {
  basis: "published_symbols";
  status: "succeeded" | "partial";
  complete: boolean;
  indexedFiles: number;
  totalFiles: number;
  analyzedFiles: number;
  skippedFiles: number;
  reasons: string[];
  reasonsTruncated: boolean;
}
export interface SourceSearchCoverage {
  basis: "stored_text";
  indexedFiles: number;
  storedTextFiles: number;
  storedTextBytes: number;
}

interface PageScope {
  repositoryId: string;
  snapshotId: string;
  commitSha: string | null;
  filters: { language: string | null; directory: string | null };
  nextCursor: string | null;
}

export type SearchPage = PageScope & (
  | { mode: "path"; analysisRunId: null; items: PathSearchItem[]; coverage: PathSearchCoverage }
  | { mode: "symbol"; analysisRunId: string; items: SymbolSearchItem[]; coverage: SymbolSearchCoverage }
  | { mode: "source"; analysisRunId: null; items: SourceSearchItem[]; coverage: SourceSearchCoverage }
);

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
const validText = (value: string, max: number) => value.trim().length > 0 && [...value].length <= max &&
  encoder.encode(value).length <= 512 && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value);
const isCursor = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 1024 && /^[\w-]+$/.test(value);

export function validateSearchQuery(mode: SearchMode, query: string): string | null {
  if (!validText(query, 128)) return "Enter a search query of up to 128 characters without control characters or line breaks.";
  return mode === "source" && [...query].length < 2 ? "Enter at least two characters for source search." : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nullableText = (value: unknown): value is string | null => value === null || typeof value === "string";
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown): value is number => count(value) && value > 0;

function isFile(item: unknown, filters: PageScope["filters"]): item is PathSearchItem {
  return isRecord(item) && typeof item.fileId === "string" && uuidPattern.test(item.fileId) &&
    typeof item.path === "string" && isSafeRelativePath(item.path) &&
    (filters.directory === null || item.path.startsWith(filters.directory + "/")) &&
    nullableText(item.language) && (filters.language === null || item.language === filters.language) &&
    nullableText(item.extension) && count(item.sizeBytes) && typeof item.isEntryPoint === "boolean" &&
    (item.fileType === "source" || item.fileType === "config" || item.fileType === "documentation" || item.fileType === "other");
}

function isPosition(value: unknown): value is SearchPosition {
  return isRecord(value) && count(value.offset) && positive(value.line) && positive(value.column);
}

function isSymbol(item: PathSearchItem & Record<string, unknown>): item is SymbolSearchItem & Record<string, unknown> {
  const { range } = item;
  return typeof item.symbolId === "string" && uuidPattern.test(item.symbolId) &&
    typeof item.name === "string" && typeof item.kind === "string" &&
    isRecord(range) && isPosition(range.start) && isPosition(range.end) &&
    range.end.offset >= range.start.offset && range.end.line >= range.start.line &&
    (range.end.line > range.start.line || range.end.column >= range.start.column);
}

function isSource(item: PathSearchItem & Record<string, unknown>, query: string): boolean {
  const { location, snippet } = item;
  if (!isRecord(location) || !isRecord(snippet) || typeof snippet.text !== "string" || !count(snippet.startOffset)) return false;
  const { startOffset, endOffset, startColumn, endColumn, startLine, endLine } = location;
  if (!count(startOffset) || !count(endOffset) || !positive(startColumn) || !positive(endColumn) ||
      !positive(startLine) || startLine !== endLine || endOffset - startOffset !== query.length ||
      endColumn - startColumn !== query.length) return false;
  const start = startOffset - snippet.startOffset;
  return start >= 0 && snippet.text.slice(start, start + query.length) === query;
}

function isCoverage(value: unknown, mode: SearchMode): boolean {
  if (!isRecord(value) || !count(value.indexedFiles)) return false;
  if (mode === "path") return value.basis === "indexed_files";
  if (mode === "source") return value.basis === "stored_text" && count(value.storedTextFiles) &&
    value.storedTextFiles <= value.indexedFiles && count(value.storedTextBytes);
  return value.basis === "published_symbols" && (value.status === "succeeded" || value.status === "partial") &&
    typeof value.complete === "boolean" && count(value.totalFiles) && count(value.analyzedFiles) &&
    count(value.skippedFiles) && Array.isArray(value.reasons) && value.reasons.every((reason) => typeof reason === "string") &&
    typeof value.reasonsTruncated === "boolean";
}

function isPage(value: unknown, input: SearchRequest, filters: PageScope["filters"]): value is SearchPage {
  if (!isRecord(value) || value.mode !== input.mode ||
      value.repositoryId !== input.repositoryId.toLowerCase() || value.snapshotId !== input.snapshotId.toLowerCase() ||
      value.analysisRunId !== (input.analysisRunId?.toLowerCase() ?? null) || !nullableText(value.commitSha) ||
      !isRecord(value.filters) || value.filters.language !== filters.language || value.filters.directory !== filters.directory ||
      !isCoverage(value.coverage, input.mode) || !Array.isArray(value.items) || value.items.length > (input.limit ?? 10) ||
      !(value.nextCursor === null || (value.items.length > 0 && isCursor(value.nextCursor)))) return false;

  return value.items.every((item: unknown) => {
    if (!isRecord(item) || !isFile(item, filters)) return false;
    if (input.mode === "symbol") return isSymbol(item);
    if (input.mode === "source") return isSource(item, input.query);
    return true;
  });
}

const failure = (code: string, message: string) => ({ ok: false as const, code, message });
const aborted = () => failure("aborted", "Search cancelled.");
const invalidResponse = () => failure("invalid_response", "Search results could not be read. Please retry.");
const apiMessages = new Map([
  ["invalid_request", "The search request is invalid."],
  ["not_found", "The selected search scope is unavailable."],
  ["capacity_exceeded", "Search is busy. Please try again shortly."],
  ["service_unavailable", "Search is temporarily unavailable. Please retry."],
]);

export async function fetchRepositorySearch(
  input: SearchRequest,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ClientApiResult<SearchPage>> {
  if (signal.aborted) return aborted();
  const queryError = validateSearchQuery(input.mode, input.query);
  if (queryError) return failure("invalid_request", queryError);

  const directory = input.directory === "/" ? null : input.directory ?? null;
  const language = input.language ?? null;
  if (!uuidPattern.test(input.repositoryId) || !uuidPattern.test(input.snapshotId) ||
      (input.mode === "symbol" ? !uuidPattern.test(input.analysisRunId) : input.analysisRunId !== undefined) ||
      (directory !== null && (!isSafeRelativePath(directory) || /\p{Cs}/u.test(directory))) ||
      (language !== null && !validText(language, 64)) ||
      (input.limit !== undefined && (!positive(input.limit) || input.limit > 20)) ||
      (input.cursor != null && !isCursor(input.cursor))) {
    return failure("invalid_request", "The search scope, filters, or pagination are invalid.");
  }

  const query = new URLSearchParams({ snapshotId: input.snapshotId, mode: input.mode, q: input.query });
  if (input.mode === "symbol") query.set("analysisRunId", input.analysisRunId);
  if (directory !== null) query.set("directory", directory);
  if (language !== null) query.set("language", language);
  if (input.limit !== undefined) query.set("limit", String(input.limit));
  if (input.cursor != null) query.set("cursor", input.cursor);
  const url = "/api/repositories/" + input.repositoryId + "/search?" + query;
  if (encoder.encode(url).length > 8192) return failure("invalid_request", "The search request is too long.");

  let response: Response;
  try {
    response = await fetcher(url, { signal, cache: "no-store" });
  } catch {
    return signal.aborted ? aborted() : failure("network_error", "Search could not connect. Please retry.");
  }
  if (signal.aborted) return aborted();

  let body: unknown;
  try { body = await response.json(); } catch { /* Handle unreadable bodies below. */ }
  if (signal.aborted) return aborted();
  if (!response.ok) {
    const code = isRecord(body) && isRecord(body.error) ? body.error.code : null;
    const message = typeof code === "string" ? apiMessages.get(code) : undefined;
    return message && typeof code === "string" ? failure(code, message) : failure("request_failed", "Search failed. Please retry.");
  }

  return isPage(body, input, { directory, language }) ? { ok: true, value: body } : invalidResponse();
}
