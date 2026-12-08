"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchIndexingHistoryPage, mergeIndexingHistory, type ClientIndexingJob } from "../lib/client/repositories";
import { formatTimestamp } from "./indexing-status";
import { CopyCommitSha } from "./copy-commit-sha";

export function IndexingHistory({ repositoryId, onLatestJob, onLoaded }: {
  repositoryId: string;
  onLatestJob(job: ClientIndexingJob | null): void;
  onLoaded(succeeded: boolean): void;
}) {
  const [items, setItems] = useState<ClientIndexingJob[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [pageError, setPageError] = useState(false);
  const requestGeneration = useRef(0);
  const activeController = useRef<AbortController | null>(null);
  const loadingLock = useRef(false);

  const fetchFirstPage = useCallback(async () => {
    const generation = ++requestGeneration.current;
    activeController.current?.abort();
    const controller = new AbortController();
    activeController.current = controller;
    const result = await fetchIndexingHistoryPage(repositoryId, null, controller.signal);
    if (generation !== requestGeneration.current || controller.signal.aborted) return;
    if (result.ok) {
      setItems(result.value.items);
      setCursor(result.value.nextCursor);
      setError("");
      setPageError(false);
      onLatestJob(result.value.items[0] ?? null);
    } else { setError(result.message); setPageError(false); }
    onLoaded(result.ok);
    setLoading(false);
    activeController.current = null;
  }, [onLatestJob, onLoaded, repositoryId]);

  useEffect(() => {
    void Promise.resolve().then(fetchFirstPage);
    return () => {
      requestGeneration.current += 1;
      activeController.current?.abort();
    };
  }, [fetchFirstPage]);

  const retry = useCallback(() => {
    loadingLock.current = false;
    setLoadingMore(false);
    setLoading(true);
    setError("");
    setPageError(false);
    void fetchFirstPage();
  }, [fetchFirstPage]);

  async function loadMore() {
    if (!cursor || loadingMore || loadingLock.current) return;
    loadingLock.current = true;
    const generation = requestGeneration.current;
    const currentCursor = cursor;
    const controller = new AbortController();
    activeController.current = controller;
    setLoadingMore(true);
    setError("");
    const result = await fetchIndexingHistoryPage(repositoryId, currentCursor, controller.signal);
    if (generation !== requestGeneration.current || controller.signal.aborted) return;
    if (result.ok) {
      setItems((existing) => mergeIndexingHistory(existing, result.value.items));
      setCursor(result.value.nextCursor);
      setPageError(false);
    } else { setError(result.message); setPageError(true); }
    loadingLock.current = false;
    setLoadingMore(false);
    activeController.current = null;
  }

  return <section className="history-section" aria-labelledby="history-title">
    <div className="section-heading">
      <div><p className="eyebrow">Repository activity</p><h2 id="history-title">Indexing history</h2></div>
      <button className="button button-quiet" type="button" onClick={retry} disabled={loading} aria-label="Refresh indexing history">↻ <span className="refresh-text">Refresh</span></button>
    </div>
    {loading && <div className="state-panel compact-state" role="status"><span className="spinner" aria-hidden="true" /> Loading indexing history…</div>}
    {!loading && error && items.length === 0 && <div className="state-panel state-error compact-state" role="alert"><p>{error}</p><button className="button button-secondary" type="button" onClick={retry}>Try again</button></div>}
    {!loading && !error && items.length === 0 && <div className="state-panel empty-history"><p>No indexing attempts yet.</p></div>}
    {!loading && items.length > 0 && <>
      {error && <div className="inline-error" role="alert">{error} <button className="text-button" type="button" onClick={pageError ? loadMore : retry}>{pageError ? "Retry page" : "Retry history"}</button></div>}
      <ol className="history-list">{items.map((job) => <li key={job.id}><HistoryItem job={job} /></li>)}</ol>
      {cursor && <div className="load-more-wrap"><button className="button button-secondary" type="button" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? <><span className="spinner" aria-hidden="true" /> Loading…</> : "Load more attempts"}</button></div>}
    </>}
  </section>;
}

function HistoryItem({ job }: { job: ClientIndexingJob }) {
  const symbol = job.status === "succeeded" ? "✓" : job.status === "failed" ? "!" : job.status === "queued" ? "Ⅱ" : "↻";
  return <article className="history-item">
    <span className={`history-symbol status-${job.status}`} aria-hidden="true">{symbol}</span>
    <div className="history-body">
      <div className="history-title-row"><h3>{job.status}</h3><time dateTime={job.createdAt}>{formatTimestamp(job.createdAt)}</time></div>
      <dl className="history-facts">
        <div><dt>Ref</dt><dd>{job.requestedRef || "Default branch"}</dd></div>
        <div><dt>Commit</dt><dd>{job.commitSha ? <CopyCommitSha sha={job.commitSha} label="history commit" display={job.commitSha.slice(0, 12)} /> : "Not resolved"}</dd></div>
        <div><dt>Files</dt><dd>{job.filesTotal === null ? `${job.filesProcessed} processed · total unknown` : `${job.filesProcessed} / ${job.filesTotal}`}</dd></div>
        <div><dt>Started</dt><dd>{formatTimestamp(job.startedAt)}</dd></div>
        <div><dt>Finished</dt><dd>{formatTimestamp(job.finishedAt)}</dd></div>
      </dl>
      {job.error && <p className="history-error"><span aria-hidden="true">!</span> {job.error.message}</p>}
    </div>
  </article>;
}
