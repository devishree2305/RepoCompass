import { sanitizeFailureCode } from "./lifecycle";

export type PublicJobStatus = "queued" | "running" | "succeeded" | "failed";

export interface JobProgressSummary {
  id: string;
  status: PublicJobStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  filesTotal: number | null;
  filesProcessed: number;
  progressPercent: number | null;
  error: { code: string; message: string } | null;
}

export interface JobRowForSummary {
  id: string;
  status: PublicJobStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  filesTotal: number | null;
  filesProcessed: number;
  errorCode: string | null;
}

export function summarizeJob(row: JobRowForSummary): JobProgressSummary {
  const progressPercent = row.filesTotal === null
    ? null
    : row.filesTotal === 0
      ? row.status === "succeeded" ? 100 : 0
      : Math.max(0, Math.min(100, Math.floor((row.filesProcessed / row.filesTotal) * 100)));
  return {
    id: row.id,
    status: row.status,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    filesTotal: row.filesTotal,
    filesProcessed: row.filesProcessed,
    progressPercent,
    error: row.status === "failed" ? sanitizeFailureCode(row.errorCode) : null,
  };
}
