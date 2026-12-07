import type { Metadata } from "next";
import { RepositoryDetailsPanel } from "../../../components/repository-details-panel";

export const metadata: Metadata = { title: "Repository" };

export default async function RepositoryPage({ params }: { params: Promise<{ repositoryId: string }> }) {
  const { repositoryId } = await params;
  return <main className="workspace subpage detail-page"><RepositoryDetailsPanel key={repositoryId} repositoryId={repositoryId} /></main>;
}
