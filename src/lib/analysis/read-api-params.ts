import { isUuid, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../api/pagination";
import { isSafeRelativePosixPath } from "../indexing/file-selection";
import { ANALYSIS_READ_LIMITS, decodeAnalysisCursor, type ReadCursor, type ReadScope } from "./read-api";

export type ParsedRead<T> = { ok: true; value: T } | { ok: false };
export function parseStatusQuery(search: URLSearchParams): ParsedRead<{ snapshotId: string }> {
  if (!only(search, ["snapshotId"]) || search.getAll("snapshotId").length !== 1) return { ok: false };
  const snapshotId = search.get("snapshotId")!;
  return isUuid(snapshotId) ? { ok: true, value: { snapshotId: snapshotId.toLowerCase() } } : { ok: false };
}
export function parseSymbolQuery(search: URLSearchParams, repositoryId: string): ParsedRead<{ scope: ReadScope; fileId: string | null; limit: number; cursor: ReadCursor | null }> {
  if (!only(search, ["snapshotId", "analysisRunId", "fileId", "limit", "cursor"])) return { ok: false };
  const scope = parseScope(search, repositoryId); if (!scope) return { ok: false };
  const fileValues = search.getAll("fileId"); if (fileValues.length > 1 || (fileValues.length === 1 && !isUuid(fileValues[0]))) return { ok: false };
  const page = parsePage(search); if (!page) return { ok: false };
  const filter = fileValues[0]?.toLowerCase() ?? "";
  const cursor = parseCursor(search, scope, filter, page.cursor, "symbols"); if (page.cursor && !cursor) return { ok: false };
  return { ok: true, value: { scope, fileId: filter || null, limit: page.limit, cursor } };
}
export function parseDependencyQuery(search: URLSearchParams, repositoryId: string, fileId: string): ParsedRead<{ scope: ReadScope; direction: "incoming" | "outgoing"; limit: number; cursor: ReadCursor | null }> {
  if (!only(search, ["snapshotId", "analysisRunId", "direction", "limit", "cursor"])) return { ok: false };
  if (!isUuid(fileId)) return { ok: false };
  const scope = parseScope(search, repositoryId); if (!scope) return { ok: false };
  const directions = search.getAll("direction"); if (directions.length !== 1 || !["incoming", "outgoing"].includes(directions[0])) return { ok: false };
  const page = parsePage(search); if (!page) return { ok: false };
  const cursor = parseCursor(search, scope, `${fileId.toLowerCase()}:${directions[0]}`, page.cursor, "references");
  if (page.cursor !== null && !cursor) return { ok: false };
  return { ok: true, value: { scope, direction: directions[0] as "incoming" | "outgoing", limit: page.limit, cursor } };
}
export function parseGraphQuery(search: URLSearchParams, repositoryId: string): ParsedRead<{ scope: ReadScope; nodeLimit: number; edgeLimit: number }> {
  if (!only(search, ["snapshotId", "analysisRunId", "nodeLimit", "edgeLimit"])) return { ok: false };
  const scope = parseScope(search, repositoryId); if (!scope) return { ok: false };
  const nodeLimit = bounded(search, "nodeLimit", ANALYSIS_READ_LIMITS.defaultGraphNodes, ANALYSIS_READ_LIMITS.maxGraphNodes);
  const edgeLimit = bounded(search, "edgeLimit", ANALYSIS_READ_LIMITS.defaultGraphEdges, ANALYSIS_READ_LIMITS.maxGraphEdges);
  return nodeLimit === null || edgeLimit === null ? { ok: false } : { ok: true, value: { scope, nodeLimit, edgeLimit } };
}
function parseScope(search: URLSearchParams, repositoryId: string): ReadScope | null {
  const snapshot = search.getAll("snapshotId"), run = search.getAll("analysisRunId");
  if (snapshot.length !== 1 || run.length !== 1 || !isUuid(repositoryId) || !isUuid(snapshot[0]) || !isUuid(run[0])) return null;
  return { repositoryId: repositoryId.toLowerCase(), snapshotId: snapshot[0].toLowerCase(), analysisRunId: run[0].toLowerCase() };
}
function parsePage(search: URLSearchParams): { limit: number; cursor: string | null } | null {
  const limits = search.getAll("limit"), cursors = search.getAll("cursor"); if (limits.length > 1 || cursors.length > 1) return null;
  const limit = limits.length ? bounded(search, "limit", DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
  if (limit === null || (cursors.length === 1 && (!cursors[0] || cursors[0].length > ANALYSIS_READ_LIMITS.maxCursorLength))) return null;
  return { limit, cursor: cursors[0] ?? null };
}
function parseCursor(search: URLSearchParams, scope: ReadScope, filter: string, value: string | null, kind: "symbols" | "references"): ReadCursor | null {
  if (!value) return null;
  const cursor = decodeAnalysisCursor(value, { ...scope, filter });
  if (!cursor) return null;
  if (kind === "symbols") {
    const [path, offset, fileId, ordinal] = cursor.key;
    if (cursor.key.length !== 4 || !isSafeRelativePosixPath(path) || !validDbInt(offset) || !isUuid(fileId) || !validDbInt(ordinal)) return null;
  } else {
    const [path, offset, id] = cursor.key;
    if (cursor.key.length !== 3 || !isSafeRelativePosixPath(path) || !validDbInt(offset) || !isUuid(id)) return null;
  }
  return cursor;
}
function bounded(search: URLSearchParams, key: string, fallback: number, maximum: number): number | null {
  const values = search.getAll(key); if (values.length > 1) return null; if (!values.length) return fallback;
  if (!/^[1-9]\d{0,3}$/.test(values[0])) return null; const value = Number(values[0]); return Number.isSafeInteger(value) && value <= maximum ? value : null;
}
function only(search: URLSearchParams, allowed: string[]): boolean { const set = new Set(allowed); for (const key of search.keys()) if (!set.has(key)) return false; return true; }
function validDbInt(value: string): boolean { return /^(0|[1-9]\d{0,9})$/.test(value) && Number(value) <= 2_147_483_647; }
