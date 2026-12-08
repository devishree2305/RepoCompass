import type { Metadata } from "next";
import { isUuid } from "../../../../lib/api/pagination";
import { RepositoryExplorer } from "../../../../components/repository-explorer";

export const metadata: Metadata = { title: "Explore codebase" };

export default async function RepositoryExplorePage({
  params,
  searchParams,
}: {
  params: Promise<{ repositoryId: string }>;
  searchParams: Promise<{ snapshotId?: string | string[] }>;
}) {
  const [{ repositoryId }, search] = await Promise.all([params, searchParams]);
  const requested = search.snapshotId;
  if (Array.isArray(requested) || (requested !== undefined && !isUuid(requested))) {
    return <main className="workspace subpage"><div className="state-panel state-error" role="alert"><h1>Invalid snapshot</h1><p>The requested successful snapshot could not be selected.</p></div></main>;
  }
  const snapshotId = requested?.toLowerCase() ?? null;
  return <main className="workspace subpage explorer-route"><RepositoryExplorer key={`${repositoryId}:${snapshotId ?? "latest"}`} repositoryId={repositoryId} initialSnapshotId={snapshotId} /></main>;
}
