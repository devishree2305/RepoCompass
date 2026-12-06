export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 50;
const MAX_CURSOR_LENGTH = 512;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export interface PageCursor {
  timestamp: string;
  id: string;
}

export type PaginationResult =
  | { ok: true; limit: number; cursor: PageCursor | null }
  | { ok: false };

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function parsePagination(search: URLSearchParams): PaginationResult {
  const allowed = new Set(["limit", "cursor"]);
  for (const key of search.keys()) if (!allowed.has(key)) return { ok: false };

  const limits = search.getAll("limit");
  const cursors = search.getAll("cursor");
  if (limits.length > 1 || cursors.length > 1) return { ok: false };

  let limit = DEFAULT_PAGE_SIZE;
  if (limits.length === 1) {
    if (!/^(?:[1-9]\d{0,2})$/.test(limits[0])) return { ok: false };
    limit = Number(limits[0]);
    if (!Number.isSafeInteger(limit) || limit > MAX_PAGE_SIZE) return { ok: false };
  }

  if (!cursors.length) return { ok: true, limit, cursor: null };
  const cursor = decodeCursor(cursors[0]);
  return cursor ? { ok: true, limit, cursor } : { ok: false };
}

export function encodeCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, t: cursor.timestamp, id: cursor.id }), "utf8").toString("base64url");
}

export function decodeCursor(value: string): PageCursor | null {
  if (!value || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) return null;
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(parsed) || Object.keys(parsed).length !== 3 ||
        parsed.v !== 1 || typeof parsed.t !== "string" || typeof parsed.id !== "string" ||
        !isUuid(parsed.id) || !isPreciseTimestamp(parsed.t)) return null;
    return { timestamp: parsed.t, id: parsed.id.toLowerCase() };
  } catch {
    return null;
  }
}

export function isPreciseTimestamp(value: string): boolean {
  if (!TIMESTAMP_PATTERN.test(value)) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const [datePart, timePart] = value.slice(0, -1).split("T");
  const [year, month, day] = datePart.split("-").map(Number);
  const [hour, minute, second] = timePart.split(":").map(Number);
  return date.toISOString().slice(0, 19) === `${datePart}T${timePart.slice(0, 8)}` &&
    year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= 31 &&
    hour <= 23 && minute <= 59 && second <= 59 && Number.isInteger(year);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
