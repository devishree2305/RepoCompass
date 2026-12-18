import { parsePagination } from "../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../lib/api/read-api";
import { authorizeOwnerMutation } from "../../../lib/api/mutation-access";
import { handleRepositorySubmission } from "../../../lib/repositories/submission";
import { listRepositoriesPage } from "../../../lib/repositories/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const rejected = authorizeOwnerMutation(request);
  if (rejected) return rejected;
  return handleRepositorySubmission(request);
}

export async function GET(request: Request): Promise<Response> {
  const pagination = parsePagination(new URL(request.url).searchParams);
  if (!pagination.ok) return readApiError(400, "invalid_request");
  try {
    const page = await listRepositoriesPage(pagination);
    return readApiJson({ items: page.items.map(repositoryFields), nextCursor: page.nextCursor });
  } catch {
    return readApiError(503, "service_unavailable");
  }
}

function repositoryFields(repository: Awaited<ReturnType<typeof listRepositoriesPage>>["items"][number]) {
  return {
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
  };
}
