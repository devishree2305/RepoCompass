import { DEFAULT_PAGE_SIZE, isUuid, MAX_PAGE_SIZE } from "./pagination";
import { isSafeRelativePosixPath } from "../indexing/file-selection";

export type FileTreeNodeType = "directory" | "file";

export interface FileTreeCursor {
  repositoryId: string;
  snapshotId: string;
  path: string;
  type: FileTreeNodeType;
  name: string;
}

export interface FileTreeQuery {
  path: string;
  snapshotId: string | null;
  limit: number;
  cursor: FileTreeCursor | null;
}

export type FileTreeQueryParseResult =
  | { ok: true; value: FileTreeQuery }
  | { ok: false };

const MAX_CURSOR_LENGTH = 16_384;

export function encodeFileTreeCursor(cursor: FileTreeCursor): string {
  return Buffer.from(JSON.stringify({
    v: 1,
    r: cursor.repositoryId,
    s: cursor.snapshotId,
    p: cursor.path,
    t: cursor.type,
    n: cursor.name,
  }), "utf8").toString("base64url");
}

export function parseFileTreeQuery(
  search: URLSearchParams,
  repositoryId: string,
): FileTreeQueryParseResult {
  if (!isUuid(repositoryId)) return { ok: false };
  const allowed = new Set(["path", "snapshotId", "limit", "cursor"]);
  for (const key of search.keys()) if (!allowed.has(key)) return { ok: false };

  const values = new Map<string, string>();
  for (const key of allowed) {
    const entries = search.getAll(key);
    if (entries.length > 1) return { ok: false };
    if (entries.length === 1) values.set(key, entries[0]);
  }

  const path = values.get("path") ?? "";
  if (values.has("path") && path === "") return { ok: false };
  if (path !== "" && !isSafeRelativePosixPath(path)) return { ok: false };

  const snapshotValue = values.get("snapshotId");
  if (snapshotValue !== undefined && !isUuid(snapshotValue)) return { ok: false };
  const snapshotId = snapshotValue?.toLowerCase() ?? null;

  let limit = DEFAULT_PAGE_SIZE;
  const limitValue = values.get("limit");
  if (limitValue !== undefined) {
    if (!/^[1-9]\d{0,2}$/.test(limitValue)) return { ok: false };
    limit = Number(limitValue);
    if (!Number.isSafeInteger(limit) || limit > MAX_PAGE_SIZE) return { ok: false };
  }

  const cursorValue = values.get("cursor");
  if (cursorValue === undefined) return { ok: true, value: { path, snapshotId, limit, cursor: null } };
  if (!snapshotId) return { ok: false };
  const cursor = decodeFileTreeCursor(cursorValue, { repositoryId, snapshotId, path });
  return cursor
    ? { ok: true, value: { path, snapshotId, limit, cursor } }
    : { ok: false };
}

export function decodeFileTreeCursor(
  value: string,
  expected: { repositoryId: string; snapshotId: string; path: string },
): FileTreeCursor | null {
  if (!value || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) return null;
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(parsed) || Object.keys(parsed).length !== 6 || parsed.v !== 1 ||
        typeof parsed.r !== "string" || typeof parsed.s !== "string" || typeof parsed.p !== "string" ||
        (parsed.t !== "directory" && parsed.t !== "file") || typeof parsed.n !== "string" ||
        !isUuid(parsed.r) || !isUuid(parsed.s) ||
        parsed.r.toLowerCase() !== expected.repositoryId.toLowerCase() ||
        parsed.s.toLowerCase() !== expected.snapshotId.toLowerCase() ||
        parsed.p !== expected.path || parsed.n.includes("/") || !isSafeRelativePosixPath(parsed.n)) return null;
    return {
      repositoryId: parsed.r.toLowerCase(),
      snapshotId: parsed.s.toLowerCase(),
      path: parsed.p,
      type: parsed.t,
      name: parsed.n,
    };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
