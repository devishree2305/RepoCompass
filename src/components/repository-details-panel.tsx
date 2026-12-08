"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchRepository, buildRepositoryDashboardModel, type ClientIndexingJob, type ClientRepository } from "../lib/client/repositories";
import { IndexingHistory } from "./indexing-history";
import { IndexingStatus } from "./indexing-status";
import { formatTimestamp } from "./indexing-status";
import { CopyCommitSha } from "./copy-commit-sha";

export function RepositoryDetailsPanel({ repositoryId }: { repositoryId: string }) {
  const [repository, setRepository] = useState<ClientRepository | null>(null);
  const [latestHistoryJob, setLatestHistoryJob] = useState<ClientIndexingJob | null>(null);
  const [historyReady, setHistoryReady] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [liveJob, setLiveJob] = useState<ClientIndexingJob | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [missing, setMissing] = useState(false);
  const [refreshWarning, setRefreshWarning] = useState("");
  const [detailsRevision, setDetailsRevision] = useState(0);
  const [historyRevision, setHistoryRevision] = useState(0);
  const hasRepository = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const request = Promise.resolve().then(() => fetchRepository(repositoryId, controller.signal));
    void request.then((result) => {
      if (controller.signal.aborted) return;
      if (result.ok) {
        hasRepository.current = true;
        setRepository(result.value);
        setError(""); setMissing(false); setRefreshWarning("");
      } else if (hasRepository.current) setRefreshWarning(result.message);
      else { setError(result.message); setMissing(result.code === "not_found"); }
      setLoading(false);
    }).catch(() => {
      if (controller.signal.aborted) return;
      if (hasRepository.current) setRefreshWarning("Repository details could not be refreshed.");
      else setError("Repository details could not be loaded. Check your connection and retry.");
      setLoading(false);
    });
    return () => controller.abort();
  }, [detailsRevision, repositoryId]);

  const handleTerminal = useCallback(() => {
    setLiveJob(null);
    setHistoryReady(false);
    setHistoryFailed(false);
    setDetailsRevision((revision) => revision + 1);
    setHistoryRevision((revision) => revision + 1);
  }, []);

  const handleJobUpdate = useCallback((job: ClientIndexingJob) => setLiveJob(job), []);
  const handleHistoryLoaded = useCallback((succeeded: boolean) => {
    setHistoryReady(true);
    setHistoryFailed(!succeeded);
  }, []);
  const handleLatestHistoryJob = useCallback((job: ClientIndexingJob | null) => setLatestHistoryJob(job), []);

  function retryDetails() {
    setError(""); setRefreshWarning(""); setLoading(!repository);
    setDetailsRevision((revision) => revision + 1);
  }

  if (loading && !repository) return <div className="state-panel" role="status"><span className="spinner" aria-hidden="true" /> Loading repository dashboard…</div>;
  if (error && !repository) return <div className="state-panel state-error" role="alert"><h2>{missing ? "Repository not found" : "Repository unavailable"}</h2><p>{error}</p><button className="button button-secondary" type="button" onClick={retryDetails}>Try again</button><Link className="text-link" href="/repositories">Back to repositories</Link></div>;
  if (!repository) return null;

  const model = buildRepositoryDashboardModel(repository, liveJob, latestHistoryJob);
  const activeJob = repository.activeJob;
  const attempt = model.currentAttempt;
  const snapshot = model.latestSuccessfulSnapshot;
  const githubUrl = `https://github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;

  return <div className="repository-dashboard">
    <div className="dashboard-back"><Link className="text-link" href="/repositories">← All repositories</Link><button className="button button-quiet" type="button" onClick={retryDetails} disabled={loading} aria-label="Refresh repository dashboard">↻ <span className="refresh-text">Refresh</span></button></div>
    {refreshWarning && <div className="monitor-warning" role="alert"><p>{refreshWarning}</p><button className="text-button" type="button" onClick={retryDetails}>Retry details</button></div>}
    <header className="dashboard-header">
      <div className="repo-monogram repo-monogram-large" aria-hidden="true">{repository.name.slice(0, 1).toUpperCase()}</div>
      <div className="dashboard-identity"><p className="eyebrow">Repository dashboard</p><h1>{repository.canonicalFullName}</h1><p>{repository.description || "No repository description provided."}</p><div className="dashboard-repo-meta"><span>Default branch <code>{repository.defaultBranch || "Not available"}</code></span><span>Added {formatTimestamp(repository.createdAt ?? null)}</span><span>Updated {formatTimestamp(repository.updatedAt ?? null)}</span></div></div>
      <a className="button button-secondary dashboard-github" href={githubUrl} target="_blank" rel="noreferrer">View on GitHub <span aria-hidden="true">↗</span></a>
    </header>

    <section className="dashboard-grid" aria-label="Repository indexing overview">
      <div className="dashboard-card current-attempt-card">
        {activeJob ? <IndexingStatus key={activeJob.id} jobId={activeJob.id} initialSummary={activeJob} onTerminal={handleTerminal} onJobUpdate={handleJobUpdate} /> :
          attempt ? <LatestAttempt job={attempt} /> : historyReady && historyFailed ? <div className="dashboard-empty" role="alert"><p className="eyebrow">Indexing status</p><h2>Latest attempt unavailable</h2><p>Indexing history could not be loaded. Use the history retry control below.</p></div> : historyReady ? <div className="dashboard-empty"><p className="eyebrow">Indexing status</p><h2>No indexing attempts</h2><p>There is no current job or previous indexing history for this repository.</p></div> : <div className="dashboard-empty" role="status"><span className="spinner" aria-hidden="true" /><p>Loading latest indexing status…</p></div>}
      </div>
      <section className="dashboard-card snapshot-card" aria-labelledby="snapshot-title">
        <p className="eyebrow">Active snapshot</p><h2 id="snapshot-title">Latest successful snapshot</h2>
        {snapshot ? <>
          <p className="snapshot-commit"><span aria-hidden="true">●</span> {snapshot.commitSha ? <CopyCommitSha sha={snapshot.commitSha} label="successful snapshot commit" /> : <span>Commit unavailable</span>}</p>
          <dl className="snapshot-facts"><div><dt>Indexed files</dt><dd>{snapshot.fileCount.toLocaleString()}</dd></div><div><dt>Completed</dt><dd>{formatTimestamp(snapshot.finishedAt)}</dd></div></dl>
          <p className="snapshot-preservation">This successful snapshot stays available while newer indexing attempts run or fail.</p>
          <Link className="button button-primary explore-codebase-button" href={`/repositories/${encodeURIComponent(repositoryId)}/explore?snapshotId=${encodeURIComponent(snapshot.jobId)}`}>
            Explore Codebase <span aria-hidden="true">→</span>
          </Link>
        </> : <div className="dashboard-empty"><p>No successful snapshot yet. A snapshot will appear after indexing completes successfully.</p></div>}
      </section>
    </section>

    {attempt && !activeJob && <section className="attempt-details" aria-labelledby="attempt-details-title">
      <div className="section-heading"><div><p className="eyebrow">Job record</p><h2 id="attempt-details-title">Latest indexing attempt</h2></div><span className={`status-badge status-${attempt.status}`}><span className="status-symbol" aria-hidden="true">{statusSymbol(attempt.status)}</span>{attempt.status}</span></div>
      <dl className="attempt-facts"><div><dt>Requested ref</dt><dd>{attempt.requestedRef || "Default branch"}</dd></div><div><dt>Resolved commit</dt><dd>{attempt.commitSha ? <CopyCommitSha sha={attempt.commitSha} label="indexing attempt commit" display={attempt.commitSha.slice(0, 12)} /> : "Not resolved"}</dd></div><div><dt>Created</dt><dd>{formatTimestamp(attempt.createdAt)}</dd></div><div><dt>Started</dt><dd>{formatTimestamp(attempt.startedAt)}</dd></div><div><dt>Finished</dt><dd>{formatTimestamp(attempt.finishedAt)}</dd></div></dl>
    </section>}

    <IndexingHistory key={historyRevision} repositoryId={repositoryId} onLatestJob={handleLatestHistoryJob} onLoaded={handleHistoryLoaded} />
  </div>;
}

function LatestAttempt({ job }: { job: ClientIndexingJob }) {
  return <section className="latest-attempt" aria-labelledby="latest-attempt-title">
    <p className="eyebrow">Indexing status</p>
    <div className="status-heading-row"><h2 id="latest-attempt-title">{job.status === "succeeded" ? "Indexing complete" : job.status === "failed" ? "Indexing did not complete" : job.status === "queued" ? "Waiting in queue" : "Indexing repository"}</h2><span className={`status-badge status-${job.status}`}><span className="status-symbol" aria-hidden="true">{statusSymbol(job.status)}</span>{job.status}</span></div>
    <p className="latest-attempt-progress">{job.filesTotal === null ? `${job.filesProcessed} files processed · total unknown` : `${job.filesProcessed} of ${job.filesTotal} files processed${job.progressPercent === null ? "" : ` · ${job.progressPercent}%`}`}</p>
    {job.error && <p className="job-failure" role="status">{job.error.message}</p>}
    <p className="snapshot-explorer-note">No job is currently active.</p>
  </section>;
}

function statusSymbol(status: ClientIndexingJob["status"]): string {
  return status === "succeeded" ? "✓" : status === "failed" ? "!" : status === "queued" ? "Ⅱ" : "↻";
}
