import { parseFileTreeQuery } from "../../../../../../lib/api/file-tree-cursor";
import { isUuid } from "../../../../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../../../../lib/api/read-api";
import { getRepositoryFileTreePage } from "../../../../../../lib/repositories/file-tree-queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ repositoryId: string }> },
): Promise<Response> {
  const { repositoryId } = await context.params;
  if (!isUuid(repositoryId)) return readApiError(400, "invalid_request");
  const parsed = parseFileTreeQuery(new URL(request.url).searchParams, repositoryId);
  if (!parsed.ok) return readApiError(400, "invalid_request");

  try {
    const result = await getRepositoryFileTreePage({ repositoryId, ...parsed.value });
    if (result.kind === "repository_not_found" || result.kind === "snapshot_not_found" ||
        result.kind === "directory_not_found") {
      return readApiError(404, "not_found");
    }
    return readApiJson({
      repositoryId: result.repositoryId,
      snapshot: result.snapshot ? {
        id: result.snapshot.id,
        commitSha: result.snapshot.commitSha,
        finishedAt: result.snapshot.finishedAt,
        fileCount: result.snapshot.fileCount,
      } : null,
      path: result.path,
      children: result.children.map((child) => child.type === "directory"
        ? { type: "directory", name: child.name, path: child.path, hasChildren: true }
        : {
            type: "file",
            fileId: child.fileId,
            name: child.name,
            path: child.path,
            extension: child.extension,
            fileType: child.fileType,
            language: child.language,
            sizeBytes: child.sizeBytes,
            isEntryPoint: child.isEntryPoint,
          }),
      nextCursor: result.nextCursor,
    });
  } catch {
    return readApiError(503, "service_unavailable");
  }
}
