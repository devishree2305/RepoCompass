"use client";

import { useIndexingMonitor } from "./use-indexing-monitor";
import type { ClientIndexingJob, ClientJobSummary } from "../lib/client/repositories";
import { CopyCommitSha } from "./copy-commit-sha";

export function IndexingStatus({ jobId, initialSummary, onTerminal, onJobUpdate }: {
  jobId: string;
  initialSummary: ClientJobSummary;
  onTerminal(jobId: string): void;
  onJobUpdate(job: ClientIndexingJob): void;
}) {
  const monitor = useIndexingMonitor(jobId, onTerminal, onJobUpdate);
  const job = monitor.job;
  const status = job ? job.status : initialSummary.status;
  const processed = job ? job.filesProcessed : initialSummary.filesProcessed;
  const total = job ? job.filesTotal : initialSummary.filesTotal;
  const percent = job ? job.progressPercent : initialSummary.progressPercent;
  const terminal = status === "succeeded" || status === "failed";

  return <section className="indexing-status" aria-labelledby="indexing-status-title">
    <div className="status-heading-row">
      <div><p className="eyebrow">Live job monitor</p><h2 id="indexing-status-title">{statusTitle(status)}</h2></div>
      <span className={`status-badge status-${status}`}><span className="status-symbol" aria-hidden="true">{statusSymbol(status)}</span>{status}</span>
    </div>

    {monitor.phase === "loading" && !job && !monitor.pollingError && <p className="monitor-note" role="status">Connecting to the indexing status API…</p>}
    <div className="progress-block" aria-live="polite" aria-atomic="true">
      {total === null || percent === null ? <progress className="job-progress" aria-label="Indexing progress, total file count is not yet known" /> :
        <progress className="job-progress" max={100} value={percent} aria-label={`Indexing progress: ${percent}%`} />}
      <div className="progress-caption">
        <span>{total === null ? `${processed.toLocaleString()} ${processed === 1 ? "file" : "files"} processed · total being determined` : `${processed.toLocaleString()} of ${total.toLocaleString()} files processed`}</span>
        {percent !== null && total !== null && <strong>{percent}%</strong>}
      </div>
    </div>

    {job && <JobFacts job={job} />}
    {job?.status === "failed" && job.error && <p className="job-failure" role="status"><span className="status-symbol" aria-hidden="true">!</span> {job.error.message}</p>}
    {job?.status === "succeeded" && <p className="job-success" role="status"><span className="status-symbol" aria-hidden="true">✓</span> Indexing completed. The successful snapshot is ready.</p>}

    {monitor.pollingError && !terminal && <div className="monitor-warning" role="alert">
      <p>{job ? `Could not refresh status. The last confirmed state is ${job.status}. Indexing may still be running.` : "Could not load job status. This does not mean indexing failed."}</p>
      <button className="text-button" type="button" onClick={monitor.retryNow}>Retry now</button>
    </div>}
    {monitor.phase === "timeout" && !terminal && <div className="monitor-warning" role="status">
      <p>Live monitoring paused after 10 minutes. The job was not marked failed; check again to resume monitoring.</p>
      <button className="button button-secondary" type="button" onClick={monitor.resumeMonitoring}>Resume monitoring</button>
    </div>}
  </section>;
}

function JobFacts({ job }: { job: ClientIndexingJob }) {
  return <dl className="job-facts">
    <div><dt>Requested ref</dt><dd>{job.requestedRef || "Default branch"}</dd></div>
    <div><dt>Resolved commit</dt><dd>{job.commitSha ? <CopyCommitSha sha={job.commitSha} label="resolved commit" display={job.commitSha.slice(0, 12)} /> : "Resolving…"}</dd></div>
    <div><dt>Created</dt><dd>{formatTimestamp(job.createdAt)}</dd></div>
    <div><dt>Started</dt><dd>{formatTimestamp(job.startedAt)}</dd></div>
    <div><dt>Finished</dt><dd>{formatTimestamp(job.finishedAt)}</dd></div>
  </dl>;
}

export function formatTimestamp(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function statusTitle(status: ClientIndexingJob["status"] | ClientJobSummary["status"]): string {
  return status === "succeeded" ? "Indexing complete" : status === "failed" ? "Indexing did not complete" : status === "queued" ? "Waiting in queue" : "Indexing repository";
}

function statusSymbol(status: ClientIndexingJob["status"] | ClientJobSummary["status"]): string {
  return status === "succeeded" ? "✓" : status === "failed" ? "!" : status === "queued" ? "Ⅱ" : "↻";
}
