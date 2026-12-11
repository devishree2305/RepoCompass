import { isUuid } from "../../../../../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../../../../../lib/api/read-api";
import { getFileDependencies } from "../../../../../../../lib/analysis/read-api";
import { parseDependencyQuery } from "../../../../../../../lib/analysis/read-api-params";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ repositoryId: string; fileId: string }> }): Promise<Response> {
  const { repositoryId, fileId } = await context.params;
  if (!isUuid(repositoryId) || !isUuid(fileId)) return readApiError(400, "invalid_request");
  const parsed = parseDependencyQuery(new URL(request.url).searchParams, repositoryId, fileId);
  if (!parsed.ok) return readApiError(400, "invalid_request");
  const result = await getFileDependencies({ ...parsed.value, fileId: fileId.toLowerCase() });
  if (result.kind === "not_found") return readApiError(404, "not_found");
  if (result.kind === "database_failure") return readApiError(503, "service_unavailable");
  return readApiJson({ repositoryId: repositoryId.toLowerCase(), snapshotId: parsed.value.scope.snapshotId, analysisRunId: parsed.value.scope.analysisRunId, fileId: fileId.toLowerCase(), direction: parsed.value.direction, items: result.value.items, nextCursor: result.value.nextCursor });
}
