import { isUuid } from "../../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../../lib/api/read-api";
import { getIndexingJobById } from "../../../../lib/indexing/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ jobId: string }> },
): Promise<Response> {
  const { jobId } = await context.params;
  if (!isUuid(jobId)) return readApiError(400, "invalid_request");
  try {
    const job = await getIndexingJobById(jobId);
    if (!job) return readApiError(404, "not_found");
    return readApiJson({
      indexingJob: {
        id: job.id,
        repositoryId: job.repositoryId,
        repository: { canonicalFullName: job.repository.canonicalFullName },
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
      },
    });
  } catch {
    return readApiError(503, "service_unavailable");
  }
}
