import type { Metadata } from "next";
import Link from "next/link";
import { RepositoryBrowser } from "../../components/repository-browser";

export const metadata: Metadata = { title: "Repositories" };

export default function RepositoriesPage() {
  return <main className="workspace subpage">
    <div className="page-heading-row"><div><p className="eyebrow"><span className="eyebrow-rule" /> Workspace</p><h1>Repositories</h1><p className="section-description">Your indexed public GitHub projects and their latest available snapshots.</p></div><Link className="button button-primary" href="/#repository-intake">Add repository <span aria-hidden="true">+</span></Link></div>
    <RepositoryBrowser />
  </main>;
}
