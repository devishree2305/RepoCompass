import { isUuid } from "../api/pagination";
import { readApiError, readApiJson } from "../api/read-api";
import { LOGIC_LIMITS } from "./contracts";
import { readLogicStatus, readPublishedLogicFile } from "./persistence";
import { configuredLogicProfile, isHash, jsonBytes } from "./persistence-validation";

type Mode = "status" | "functions" | "graph" | "spring";
const unavailable = () => readApiJson({ error: { code: "logic_unavailable", message: "Logic data is unavailable." } }, 503);
const tooLarge = () => readApiJson({ error: { code: "resource_limit", message: "Logic response exceeds its size limit." } }, 503);
function bounded(value: unknown): Response {
  return jsonBytes(value) <= LOGIC_LIMITS.responseBytesPerFunction ? readApiJson(value) : tooLarge();
}

export async function handleLogicRead(request: Request, repositoryId: string, mode: Mode, functionKey?: string): Promise<Response> {
  const invalid = () => readApiError(400, "invalid_request");
  const query = new URL(request.url).searchParams;
  const allowed = mode === "status" ? ["snapshotId"] : mode === "functions" ? ["snapshotId", "runId", "fileId", "limit", "cursor"] : ["snapshotId", "runId", "fileId"];
  if (!isUuid(repositoryId) || [...query.keys()].some(key => !allowed.includes(key) || query.getAll(key).length !== 1)) return invalid();
  const snapshotId = query.get("snapshotId")?.toLowerCase();
  if (!snapshotId || !isUuid(snapshotId)) return invalid();
  const scope = { repositoryId: repositoryId.toLowerCase(), snapshotId };
  const runId = query.get("runId")?.toLowerCase(), fileId = query.get("fileId")?.toLowerCase();
  if (mode !== "status" && (!runId || !isUuid(runId) || !fileId || !isUuid(fileId))) return invalid();
  if (mode === "graph" && !isHash(functionKey)) return invalid();
  const rawLimit = query.get("limit") ?? "20";
  if (!/^(?:[1-9]|1[0-9]|2[0-5])$/.test(rawLimit)) return invalid();
  const limit = Number(rawLimit);
  const cursor = query.get("cursor");
  const cursorPrefix = [scope.repositoryId, snapshotId, runId, fileId].join(":");
  const encode = (offset: number, key: string) => Buffer.from(`${cursorPrefix}:${offset}:${key}`, "utf8").toString("base64url");
  let after: { offset: number; key: string } | null = null;
  if (cursor !== null) {
    if (!/^[A-Za-z0-9_-]{1,400}$/.test(cursor)) return invalid();
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    if (!decoded.startsWith(`${cursorPrefix}:`)) return invalid();
    const [offset, key, extra] = decoded.slice(cursorPrefix.length + 1).split(":");
    if (extra !== undefined || !/^(?:0|[1-9]\d{0,5})$/.test(offset) || Number(offset) > LOGIC_LIMITS.sourceBytesPerFile || !isHash(key) || encode(Number(offset), key) !== cursor) return invalid();
    after = { offset: Number(offset), key };
  }
  if (!configuredLogicProfile(process.env.REPOCOMPASS_LOGIC_PROFILE)) return unavailable();
  try {
    if (mode === "status") {
      const result = await readLogicStatus(scope);
      return result.kind === "ok" ? bounded(result.value) : result.kind === "not_found" ? readApiError(404, "not_found") : unavailable();
    }
    const result = await readPublishedLogicFile({ ...scope, runId: runId!, fileId: fileId! });
    if (result.kind !== "ok") return result.kind === "not_found" ? readApiError(404, "not_found") : unavailable();
    const { file, run } = result.value;
    const base = { ...scope, runId: run.id, fileId: file.manifest.fileId, path: file.manifest.relativePath,
      contentSha256: file.manifest.contentSha256, language: file.manifest.language, coverage: file.coverage, reasons: file.reasons,
      springCoverage: file.springCoverage, springReasons: file.springReasons };
    if (mode === "spring") return bounded({ ...base, evidence: file.springEvidence });
    if (mode === "graph") {
      const fn = file.functions.find(item => item.definition.id === functionKey);
      return fn ? bounded({ ...base, function: fn }) : readApiError(404, "not_found");
    }
    const sorted = [...file.functions].sort((a, b) => a.definition.declaration.start.offset - b.definition.declaration.start.offset || (a.definition.id < b.definition.id ? -1 : a.definition.id > b.definition.id ? 1 : 0));
    const start = after ? sorted.findIndex(fn => fn.definition.declaration.start.offset === after.offset && fn.definition.id === after.key) + 1 : 0;
    if (after && start === 0) return invalid();
    const page = sorted.slice(start, start + limit);
    const last = page.at(-1);
    const nextCursor = last && start + page.length < sorted.length ? encode(last.definition.declaration.start.offset, last.definition.id) : null;
    return bounded({ ...base, items: page.map(fn => ({ definition: fn.definition, coverage: fn.coverage, reasons: fn.reasons })), nextCursor });
  } catch { return unavailable(); }
}
