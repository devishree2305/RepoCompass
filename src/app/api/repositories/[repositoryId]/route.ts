import { isUuid } from "../../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../../lib/api/read-api";
import { getRepositoryById } from "../../../../lib/repositories/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ repositoryId: string }> },
): Promise<Response> {
  const { repositoryId } = await context.params;
  if (!isUuid(repositoryId)) return readApiError(400, "invalid_request");
  try {
    const repository = await getRepositoryById(repositoryId);
    if (!repository) return readApiError(404, "not_found");
    return readApiJson({
      repository: {
        id: repository.id,
        owner: repository.owner,
        name: repository.name,
        canonicalFullName: repository.canonicalFullName,
        defaultBranch: repository.defaultBranch,
        description: repository.description,
        createdAt: repository.createdAt,
        updatedAt: repository.updatedAt,
        activeJob: repository.activeJob,
        latestSuccessfulSnapshot: repository.latestSuccessfulSnapshot,
      },
    });
  } catch {
    return readApiError(503, "service_unavailable");
  }
}
