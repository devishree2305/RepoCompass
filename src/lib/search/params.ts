import { createHash } from "node:crypto";
import { isUuid } from "../api/pagination";
import { isSafeRelativePosixPath } from "../indexing/file-selection";

export interface Search {
  repositoryId: string;
  snapshotId: string;
  analysisRunId: string | null;
  mode: "path" | "symbol" | "source";
  q: string;
  directory: string | null;
  language: string | null;
  limit: number;
  anchor: string | null;
}

function textValid(text: string, max: number) {
  return text.trim().length > 0 && [...text].length <= max && Buffer.byteLength(text) <= 512 &&
    !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text);
}

export function cursorFor(s: Search, id: string) {
  const fields = [1, s.repositoryId, s.snapshotId, s.analysisRunId, s.mode, s.q,
    s.language, s.directory, s.limit, id];
  const checksum = createHash("sha256").update(JSON.stringify(fields)).digest("base64url");
  return Buffer.from(JSON.stringify([1, id, checksum])).toString("base64url");
}

export function parseSearch(repositoryId: string, url: URL): Search | null {
  if (!isUuid(repositoryId) || Buffer.byteLength(url.pathname + url.search) > 8192) return null;
  try { decodeURIComponent(url.search); } catch { return null; }
  const p = url.searchParams;
  const allowed = ["snapshotId", "analysisRunId", "mode", "q", "language", "directory", "limit", "cursor"];
  for (const k of p.keys()) if (!allowed.includes(k) || p.getAll(k).length !== 1) return null;
  const snapshot = p.get("snapshotId"), run = p.get("analysisRunId"), mode = p.get("mode");
  const q = p.get("q"), directory = p.get("directory"), language = p.get("language");
  const limit = p.get("limit") ?? "10";
  if (!snapshot || !isUuid(snapshot) || (mode !== "path" && mode !== "symbol" && mode !== "source") ||
      (mode === "symbol" ? !run || !isUuid(run) : run !== null) ||
      !q || !textValid(q, 128) || (mode === "source" && [...q].length < 2) ||
      (directory !== null && !isSafeRelativePosixPath(directory)) ||
      (language !== null && !textValid(language, 64)) || !/^(?:[1-9]|1\d|20)$/.test(limit)) return null;
  const s: Search = { repositoryId: repositoryId.toLowerCase(), snapshotId: snapshot.toLowerCase(),
    analysisRunId: run?.toLowerCase() ?? null, mode, q, directory, language, limit: Number(limit), anchor: null };
  const cursor = p.get("cursor");
  if (cursor !== null) {
    if (!cursor || cursor.length > 1024 || !/^[\w-]+$/.test(cursor)) return null;
    try {
      const data: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (!Array.isArray(data) || typeof data[1] !== "string" || !isUuid(data[1]) ||
          cursorFor(s, data[1]) !== cursor) return null;
      s.anchor = data[1];
    } catch { return null; }
  }
  return s;
}
