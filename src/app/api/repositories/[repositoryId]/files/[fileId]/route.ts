import { isUuid } from "../../../../../../lib/api/pagination";
import { readApiError, readApiJson } from "../../../../../../lib/api/read-api";
import { getRepositoryFileContent } from "../../../../../../lib/repositories/file-content-query";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ repositoryId: string; fileId: string }> },
): Promise<Response> {
  const { repositoryId, fileId } = await context.params;
  if (!isUuid(repositoryId) || !isUuid(fileId)) return readApiError(400, "invalid_request");

  const search = new URL(request.url).searchParams;
  if ([...search.keys()].some((key) => key !== "snapshotId")) {
    return readApiError(400, "invalid_request");
  }
  const snapshotIds = search.getAll("snapshotId");
  if (snapshotIds.length !== 1 || !isUuid(snapshotIds[0])) {
    return readApiError(400, "invalid_request");
  }

  try {
    const result = await getRepositoryFileContent({
      repositoryId: repositoryId.toLowerCase(),
      fileId: fileId.toLowerCase(),
      snapshotId: snapshotIds[0].toLowerCase(),
    });
    if (result.kind === "not_found") return readApiError(404, "not_found");

    return readApiJson({
      repositoryId: result.value.repositoryId,
      snapshot: {
        id: result.value.snapshot.id,
        commitSha: result.value.snapshot.commitSha,
        finishedAt: result.value.snapshot.finishedAt,
        fileCount: result.value.snapshot.fileCount,
      },
      file: {
        id: result.value.file.id,
        path: result.value.file.path,
        language: result.value.file.language,
        extension: result.value.file.extension,
        fileType: result.value.file.fileType,
        sizeBytes: result.value.file.sizeBytes,
        isEntryPoint: result.value.file.isEntryPoint,
        content: result.value.file.content,
      },
    });
  } catch {
    return readApiError(503, "service_unavailable");
  }
}
