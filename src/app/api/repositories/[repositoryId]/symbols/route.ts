import { isUuid } from "../../../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../../../lib/api/read-api";
import { getAnalysisSymbols } from "../../../../../lib/analysis/read-api";
import { parseSymbolQuery } from "../../../../../lib/analysis/read-api-params";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ repositoryId: string }> }): Promise<Response> {
  const { repositoryId } = await context.params;
  if (!isUuid(repositoryId)) return readApiError(400, "invalid_request");
  const parsed = parseSymbolQuery(new URL(request.url).searchParams, repositoryId);
  if (!parsed.ok) return readApiError(400, "invalid_request");
  const result = await getAnalysisSymbols(parsed.value);
  if (result.kind === "not_found") return readApiError(404, "not_found");
  if (result.kind === "database_failure") return readApiError(503, "service_unavailable");
  return readApiJson({ repositoryId: repositoryId.toLowerCase(), snapshotId: parsed.value.scope.snapshotId, analysisRunId: parsed.value.scope.analysisRunId, items: result.value.items, nextCursor: result.value.nextCursor });
}
