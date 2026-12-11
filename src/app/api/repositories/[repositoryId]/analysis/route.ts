import { isUuid } from "../../../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../../../lib/api/read-api";
import { getAnalysisStatus } from "../../../../../lib/analysis/read-api";
import { parseStatusQuery } from "../../../../../lib/analysis/read-api-params";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ repositoryId: string }> }): Promise<Response> {
  const { repositoryId } = await context.params;
  if (!isUuid(repositoryId)) return readApiError(400, "invalid_request");
  const parsed = parseStatusQuery(new URL(request.url).searchParams);
  if (!parsed.ok) return readApiError(400, "invalid_request");
  const result = await getAnalysisStatus(repositoryId.toLowerCase(), parsed.value.snapshotId);
  if (result.kind === "not_found") return readApiError(404, "not_found");
  if (result.kind === "database_failure") return readApiError(503, "service_unavailable");
  return readApiJson({ analysis: result.value });
}
