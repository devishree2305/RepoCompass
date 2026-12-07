"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchRepositoryPage, mergeRepositories, type ClientRepository } from "../lib/client/repositories";

export function RepositoryBrowser({ compact = false }: { compact?: boolean }) {
  const [items, setItems] = useState<ClientRepository[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef(0);
  const controllers = useRef(new Set<AbortController>());
  const loadingMoreLock = useRef(false);

  const fetchFirstPage = useCallback(async () => {
    const id = ++requestId.current;
    controllers.current.forEach((controller) => controller.abort());
    controllers.current.clear();
    const controller = new AbortController();
    controllers.current.add(controller);
    const result = await fetchRepositoryPage(null, controller.signal);
    controllers.current.delete(controller);
    if (id !== requestId.current || controller.signal.aborted) return;
    if (result.ok) { setItems(result.value.items); setCursor(result.value.nextCursor); }
    else setError(result.message);
    setLoading(false);
  }, []);

  useEffect(() => {
    const currentControllers = controllers.current;
    void Promise.resolve().then(fetchFirstPage);
    return () => { requestId.current += 1; currentControllers.forEach((controller) => controller.abort()); currentControllers.clear(); };
  }, [fetchFirstPage]);

  function refresh() {
    loadingMoreLock.current = false;
    setLoadingMore(false);
    setLoading(true); setError(""); setItems([]); setCursor(null);
    void fetchFirstPage();
  }

  async function loadMore() {
    if (!cursor || loadingMore || loadingMoreLock.current) return;
    loadingMoreLock.current = true;
    const id = requestId.current;
    const currentCursor = cursor;
    const controller = new AbortController();
    controllers.current.add(controller);
    setLoadingMore(true); setError("");
    const result = await fetchRepositoryPage(currentCursor, controller.signal);
    controllers.current.delete(controller);
    if (id !== requestId.current || controller.signal.aborted) return;
    if (result.ok) {
      setItems((previous) => mergeRepositories(previous, result.value.items));
      setCursor(result.value.nextCursor);
    } else setError(result.message);
    loadingMoreLock.current = false;
    setLoadingMore(false);
  }

  return (
    <section className="repository-list-section" aria-labelledby={compact ? "recent-repositories-title" : "repository-list-title"}>
      <div className="section-heading">
        <div><p className="eyebrow">Workspace</p><h2 id={compact ? "recent-repositories-title" : "repository-list-title"}>{compact ? "Recent repositories" : "Repositories"}</h2></div>
        <button className="button button-quiet refresh-button" type="button" onClick={refresh} disabled={loading} aria-label="Refresh repositories">↻ <span className="refresh-text">Refresh</span></button>
      </div>
      {loading && <div className="state-panel" role="status"><span className="spinner" aria-hidden="true" /> Loading repositories…</div>}
      {!loading && error && items.length === 0 && <div className="state-panel state-error" role="alert"><p>{error}</p><button className="button button-secondary" onClick={refresh}>Try again</button></div>}
      {!loading && !error && items.length === 0 && <div className="state-panel empty-state"><span className="empty-icon" aria-hidden="true">⌕</span><h3>No repositories yet</h3><p>Submit a public GitHub repository to start your workspace.</p><Link href="#repository-intake" className="text-link">Add a repository <span aria-hidden="true">→</span></Link></div>}
      {!loading && items.length > 0 && <>
        <ul className="repository-list">
          {items.map((repository) => <li key={repository.id}><RepositoryRow repository={repository} /></li>)}
        </ul>
        {error && <div className="inline-error" role="alert">{error} <button className="text-button" type="button" onClick={loadMore}>Retry page</button></div>}
        {cursor && !compact && <div className="load-more-wrap"><button className="button button-secondary" type="button" onClick={() => void loadMore()} disabled={loadingMore}>
          {loadingMore ? <><span className="spinner" aria-hidden="true" /> Loading…</> : "Load more repositories"}
        </button></div>}
        {cursor && compact && <Link className="text-link view-all-link" href="/repositories">View all repositories <span aria-hidden="true">→</span></Link>}
      </>}
    </section>
  );
}

function RepositoryRow({ repository }: { repository: ClientRepository }) {
  const job = repository.activeJob;
  const snapshot = repository.latestSuccessfulSnapshot;
  const status = job ? job.status : snapshot ? "indexed" : "not indexed";
  return <article className="repository-row">
    <div className="repo-monogram" aria-hidden="true">{repository.name.slice(0, 1).toUpperCase()}</div>
    <div className="repo-main">
      <Link className="repo-name" href={`/repositories/${encodeURIComponent(repository.id)}`}>{repository.canonicalFullName}</Link>
      <p className="repo-description">{repository.description || "No repository description provided."}</p>
      <div className="repo-meta">
        {repository.defaultBranch && <span><span className="meta-icon" aria-hidden="true">⑂</span> {repository.defaultBranch}</span>}
        {snapshot && <span>{snapshot.fileCount.toLocaleString()} {snapshot.fileCount === 1 ? "file" : "files"} indexed</span>}
        {snapshot && <span>Snapshot {snapshot.commitSha?.slice(0, 7) ?? "available"}</span>}
      </div>
    </div>
    <span className={`status-badge status-${status.replaceAll(" ", "-")}`}><span className="status-dot" aria-hidden="true" />{status}</span>
  </article>;
}
