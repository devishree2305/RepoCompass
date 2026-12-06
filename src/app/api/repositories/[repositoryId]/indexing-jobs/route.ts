import { isUuid, parsePagination } from "../../../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../../../lib/api/read-api";
import { listRepositoryIndexingJobsPage } from "../../../../../lib/indexing/queries";
import { repositoryExists } from "../../../../../lib/repositories/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ repositoryId: string }> },
): Promise<Response> {
  const { repositoryId } = await context.params;
  if (!isUuid(repositoryId)) return readApiError(400, "invalid_request");
  const pagination = parsePagination(new URL(request.url).searchParams);
  if (!pagination.ok) return readApiError(400, "invalid_request");
  try {
    if (!(await repositoryExists(repositoryId))) return readApiError(404, "not_found");
    const page = await listRepositoryIndexingJobsPage({ repositoryId, ...pagination });
    return readApiJson({ repositoryId, items: page.items.map(jobFields), nextCursor: page.nextCursor });
  } catch {
    return readApiError(503, "service_unavailable");
  }
}

function jobFields(job: Awaited<ReturnType<typeof listRepositoryIndexingJobsPage>>["items"][number]) {
  return {
    id: job.id,
    repositoryId: job.repositoryId,
    status: job.status,
    requestedRef: job.requestedRef,
    commitSha: job.commitSha,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    filesTotal: job.filesTotal,
    filesProcessed: job.filesProcessed,
    progressPercent: job.progressPercent,
    error: job.error,
  };
}
