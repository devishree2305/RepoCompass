import type { Pool, PoolClient } from "pg";
import { createGitHubClient, GitHubApiError } from "../github/client";
import { parseRepositoryUrl, type ParsedRepositoryUrl } from "../github/repository-url";
import { getPool } from "../db/pool";
import {
  claimNextQueuedIndexingJob,
  completeIndexingJob,
  failIndexingJob,
  persistIndexingFileBatch,
  recoverInterruptedRunningJobs,
  setIndexingJobFileTotal,
  type AcquiredWorkerLockSession,
  type ClaimedIndexingJob,
  type IndexingFailureCode,
  type IndexingFileBatchItem,
} from "./lifecycle";
import { acquireIndexingWorkerLock, type HeldIndexingWorkerLock } from "./worker-lock";
import {
  DEFAULT_INDEXING_LIMITS,
  inspectRepositoryFileBytes,
  selectRepositoryFiles,
} from "./file-selection";
import {
  claimNextQueuedAnalysisRun,
  reconcileSuccessfulSnapshots,
  recoverInterruptedAnalysisRuns,
  type ClaimAnalysisRunResult,
  type ClaimedAnalysisRun,
  type ReconcileAnalysisResult,
} from "../analysis/persistence";
import { ANALYSIS_WORKER_LIMITS, processClaimedAnalysisRun, type ProcessAnalysisResult } from "../analysis/worker";

export const WORKER_LIMITS = Object.freeze({
  jobDeadlineMs: 5 * 60 * 1_000,
  fileFetchConcurrency: 4,
  idlePollMs: 1_000,
  lockCheckMs: 1_000,
  analysisDeadlineMs: ANALYSIS_WORKER_LIMITS.deadlineMs,
  analysisReconcileEveryLoops: 5,
});

const COMMIT_SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export interface WorkerGitHubClient {
  resolveCommit: ReturnType<typeof createGitHubClient>["resolveCommit"];
  getRecursiveTree: ReturnType<typeof createGitHubClient>["getRecursiveTree"];
  getBlob: ReturnType<typeof createGitHubClient>["getBlob"];
}

export interface WorkerDependencies {
  pool: Pick<Pool, "connect" | "query">;
  createGitHubClient(signal: AbortSignal): WorkerGitHubClient;
  claim(client: PoolClient): ReturnType<typeof claimNextQueuedIndexingJob>;
  recover(session: AcquiredWorkerLockSession): Promise<{ kind: "recovered"; jobsFailed: number } | { kind: "worker_lock_not_held" | "database_failure" }>;
  claimAnalysis(session: AcquiredWorkerLockSession): Promise<ClaimAnalysisRunResult>;
  reconcileAnalysis(session: AcquiredWorkerLockSession): Promise<ReconcileAnalysisResult>;
  processAnalysis(run: ClaimedAnalysisRun, session: AcquiredWorkerLockSession, signal: AbortSignal, deadlineMs: number): Promise<ProcessAnalysisResult>;
  setFileTotal(jobId: string, total: number, client: PoolClient): ReturnType<typeof setIndexingJobFileTotal>;
  persistBatch(
    jobId: string,
    files: readonly IndexingFileBatchItem[],
    processedCount: number,
    client: PoolClient,
  ): ReturnType<typeof persistIndexingFileBatch>;
  complete(jobId: string, client: PoolClient): ReturnType<typeof completeIndexingJob>;
  fail(jobId: string, code: IndexingFailureCode, client: PoolClient): ReturnType<typeof failIndexingJob>;
  loadRepository(repositoryId: string, client: PoolClient): Promise<ParsedRepositoryUrl | null>;
  sleep?(ms: number): Promise<void>;
  interval?(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval?(handle: ReturnType<typeof setInterval>): void;
}

export interface WorkerOptions {
  deadlineMs?: number;
  concurrency?: number;
  pollIntervalMs?: number;
  lockCheckIntervalMs?: number;
  analysisDeadlineMs?: number;
  installSignalHandlers?: boolean;
}

export type WorkerStartResult =
  | { kind: "started"; stop(): Promise<void> }
  | { kind: "stopped" }
  | { kind: "already_running" }
  | { kind: "database_failure" };

export function createIndexingWorker(
  dependencies: WorkerDependencies = createDefaultDependencies(),
  options: WorkerOptions = {},
) {
  const deadlineMs = options.deadlineMs ?? WORKER_LIMITS.jobDeadlineMs;
  const concurrency = options.concurrency ?? WORKER_LIMITS.fileFetchConcurrency;
  const pollIntervalMs = options.pollIntervalMs ?? WORKER_LIMITS.idlePollMs;
  const lockCheckIntervalMs = options.lockCheckIntervalMs ?? WORKER_LIMITS.lockCheckMs;
  const analysisDeadlineMs = options.analysisDeadlineMs ?? WORKER_LIMITS.analysisDeadlineMs;
  if (![deadlineMs, concurrency, pollIntervalMs, lockCheckIntervalMs, analysisDeadlineMs].every(Number.isSafeInteger) ||
      deadlineMs <= 0 || deadlineMs > WORKER_LIMITS.jobDeadlineMs ||
      concurrency <= 0 || concurrency > WORKER_LIMITS.fileFetchConcurrency ||
      pollIntervalMs <= 0 || lockCheckIntervalMs <= 0 || analysisDeadlineMs <= 0 || analysisDeadlineMs > ANALYSIS_WORKER_LIMITS.deadlineMs) {
    throw new RangeError("Worker limits must be positive safe integers.");
  }

  let startPromise: Promise<WorkerStartResult> | undefined;
  let workerClient: PoolClient | undefined;
  let workerLock: HeldIndexingWorkerLock | undefined;
  let lockSession: AcquiredWorkerLockSession | undefined;
  let loopPromise: Promise<void> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let stopRequested = false;
  let lockLost = false;
  let activeJobAbort: AbortController | undefined;
  let activeAnalysisAbort: AbortController | undefined;
  let sleepAbort: AbortController | undefined;
  let lockCheckPromise: Promise<boolean> | undefined;
  const shutdownHandlers = new Map<NodeJS.Signals, () => void>();

  function start(): Promise<WorkerStartResult> {
    startPromise ??= initialize();
    return startPromise;
  }

  async function initialize(): Promise<WorkerStartResult> {
    try {
      const lockResult = await acquireIndexingWorkerLock(dependencies.pool);
      if (lockResult.kind === "already_running") return { kind: "already_running" };
      if (lockResult.kind !== "acquired") return { kind: "database_failure" };
      workerLock = lockResult.lock;
      workerClient = workerLock.client;
      lockSession = workerLock.session;
      const recovery = await dependencies.recover(lockSession);
      if (recovery.kind !== "recovered") {
        await releaseWorkerLock();
        return { kind: "database_failure" };
      }
      if (stopRequested) {
        await releaseWorkerLock();
        return { kind: "stopped" };
      }

      heartbeat = (dependencies.interval ?? setInterval)(
        () => void monitorLock(),
        lockCheckIntervalMs,
      );
      if (typeof heartbeat === "object" && "unref" in heartbeat) heartbeat.unref();
      if (options.installSignalHandlers !== false) installShutdownHandlers();
      loopPromise = runLoop();
      return { kind: "started", stop };
    } catch {
      await releaseWorkerLock(true);
      return { kind: "database_failure" };
    }
  }

  async function monitorLock(): Promise<boolean> {
    if (lockLost || !lockSession) return false;
    if (lockCheckPromise) return lockCheckPromise;
    lockCheckPromise = lockSession.assertHeld()
      .catch(() => false)
      .then((held) => {
        if (!held) {
          lockLost = true;
          stopRequested = true;
          activeJobAbort?.abort();
          activeAnalysisAbort?.abort();
          sleepAbort?.abort();
        }
        return held;
      })
      .finally(() => { lockCheckPromise = undefined; });
    return lockCheckPromise;
  }

  async function runLoop(): Promise<void> {
    let preferredQueue: "indexing" | "analysis" = "indexing";
    let loopsSinceReconcile = 0;
    let reconciliationDue = true;
    try {
      while (!stopRequested && !lockLost) {
        if (!(await monitorLock())) break;
        if (reconciliationDue || loopsSinceReconcile >= WORKER_LIMITS.analysisReconcileEveryLoops) {
          if (!lockSession) break;
          let reconciled: ReconcileAnalysisResult;
          try { reconciled = await dependencies.reconcileAnalysis(lockSession); }
          catch { reconciled = { kind: "database_failure" }; }
          if (reconciled.kind === "worker_lock_lost") { lockLost = true; stopRequested = true; break; }
          reconciliationDue = false;
          loopsSinceReconcile = 0;
          // Analysis reconciliation is best-effort; indexing must keep making progress
          // if analysis tables are temporarily unavailable.
          if (reconciled.kind !== "reconciled") await wait(pollIntervalMs);
        }
        if (!workerClient || !lockSession) break;
        let work: { queue: "indexing"; job: ClaimedIndexingJob } | { queue: "analysis"; job: ClaimedAnalysisRun } | undefined;
        let failedClaims = 0;
        const queues = [preferredQueue, preferredQueue === "indexing" ? "analysis" : "indexing"] as const;
        for (const queue of queues) {
          let result: Awaited<ReturnType<WorkerDependencies["claim"]>> | ClaimAnalysisRunResult;
          try {
            result = queue === "indexing"
              ? await dependencies.claim(workerClient)
              : await dependencies.claimAnalysis(lockSession);
          } catch {
            failedClaims += 1;
            continue;
          }
          if (result.kind === "worker_lock_lost") {
            lockLost = true;
            stopRequested = true;
            activeAnalysisAbort?.abort();
            break;
          }
          if (result.kind === "database_failure") { failedClaims += 1; continue; }
          if (result.kind === "claimed") {
            work = queue === "indexing"
              ? { queue, job: (result as Awaited<ReturnType<WorkerDependencies["claim"]>> & { kind: "claimed" }).job }
              : { queue, job: (result as Extract<ClaimAnalysisRunResult, { kind: "claimed" }>).run };
            break;
          }
        }
        if (lockLost) break;
        if (!work) {
          loopsSinceReconcile += 1;
          if (failedClaims === 2) { await wait(pollIntervalMs); continue; }
          await wait(pollIntervalMs);
          continue;
        }
        preferredQueue = work.queue === "indexing" ? "analysis" : "indexing";
        loopsSinceReconcile += 1;
        if (work.queue === "indexing") {
          if (await processJob(work.job)) reconciliationDue = true;
        } else {
          await processAnalysis(work.job);
        }
      }
    } finally {
      await cleanup();
    }
  }

  async function processJob(job: ClaimedIndexingJob): Promise<boolean> {
    const operationClient = workerClient;
    if (!operationClient) return false;
    const controller = new AbortController();
    activeJobAbort = controller;
    let succeeded = false;
    let deadlineExceeded = false;
    const deadline = setTimeout(() => {
      deadlineExceeded = true;
      controller.abort();
    }, deadlineMs);

    try {
      assertWithinDeadline();
      if (!(await monitorLock())) throw new WorkerRunError("worker_interrupted");
      if (!job.commitSha || !COMMIT_SHA_PATTERN.test(job.commitSha)) {
        throw new WorkerRunError("invalid_repository_tree");
      }
      const repository = await dependencies.loadRepository(job.repositoryId, operationClient);
      assertWithinDeadline();
      if (!repository) throw new WorkerRunError("invalid_repository_tree");
      const github = dependencies.createGitHubClient(controller.signal);
      const commit = await github.resolveCommit(repository, null, job.commitSha);
      assertWithinDeadline();
      if (commit.sha.toLowerCase() !== job.commitSha.toLowerCase()) {
        throw new WorkerRunError("invalid_repository_tree");
      }
      const tree = await github.getRecursiveTree(repository, commit);
      assertWithinDeadline();
      const selection = selectRepositoryFiles(tree.entries, DEFAULT_INDEXING_LIMITS);
      if (selection.kind === "job_failure") {
        throw new WorkerRunError(
          selection.reason === "invalid_tree" ? "invalid_repository_tree" : "repository_too_large",
        );
      }

      const initialized = await dependencies.setFileTotal(job.id, selection.files.length, operationClient);
      assertWithinDeadline();
      if (initialized.kind !== "updated") throw new WorkerRunError("file_persistence_failed");

      for (let index = 0; index < selection.files.length; index += concurrency) {
        if (!(await monitorLock())) throw new WorkerRunError("worker_interrupted");
        const chunk = selection.files.slice(index, index + concurrency);
        const outcomes = await Promise.allSettled(chunk.map(async (selected): Promise<IndexingFileBatchItem | null> => {
          const bytes = await github.getBlob(repository, selected.blobSha, {
            maxBytes: DEFAULT_INDEXING_LIMITS.maxFileBytes,
            expectedSize: selected.sizeBytes,
          });
          const inspected = inspectRepositoryFileBytes(bytes, DEFAULT_INDEXING_LIMITS.maxFileBytes);
          if (inspected.kind !== "accepted") return null;
          return {
            path: selected.path,
            extension: selected.extension,
            fileType: selected.fileType,
            language: selected.language,
            sizeBytes: inspected.sizeBytes,
            isEntryPoint: false,
            content: inspected.content,
            contentSha256: inspected.sha256,
          };
        }));
        const failedFetch = outcomes.find((outcome) => outcome.status === "rejected");
        if (failedFetch?.status === "rejected") throw failedFetch.reason;
        const fetched = outcomes.map((outcome) =>
          outcome.status === "fulfilled" ? outcome.value : null,
        );

        if (!(await monitorLock())) throw new WorkerRunError("worker_interrupted");
        const persisted = await dependencies.persistBatch(
          job.id,
          fetched.filter((file): file is IndexingFileBatchItem => file !== null),
          chunk.length,
          operationClient,
        );
        assertWithinDeadline();
        if (persisted.kind !== "updated") throw new WorkerRunError("file_persistence_failed");
      }

      assertWithinDeadline();
      if (!(await monitorLock())) throw new WorkerRunError("worker_interrupted");
      const completed = await dependencies.complete(job.id, operationClient);
      assertWithinDeadline();
      if (completed.kind !== "updated") throw new WorkerRunError("file_persistence_failed");
      succeeded = true;
    } catch (error) {
      const code: IndexingFailureCode = deadlineExceeded
        ? "indexing_timeout"
        : lockLost
          ? "worker_interrupted"
          : error instanceof WorkerRunError
            ? error.code
            : error instanceof GitHubApiError
              ? mapGitHubError(error)
              : "unknown_error";
      if (!lockLost) {
        try {
          await dependencies.fail(job.id, code, operationClient);
        } catch {
          // Leave an untransitioned job for startup recovery if persistence is unavailable.
        }
      }
    } finally {
      clearTimeout(deadline);
      if (activeJobAbort === controller) activeJobAbort = undefined;
    }
    return succeeded;

    function assertWithinDeadline(): void {
      if (deadlineExceeded) throw new WorkerRunError("indexing_timeout");
    }
  }

  async function processAnalysis(run: ClaimedAnalysisRun): Promise<void> {
    if (!lockSession) return;
    const controller = new AbortController();
    activeAnalysisAbort = controller;
    try {
      await dependencies.processAnalysis(run, lockSession, controller.signal, analysisDeadlineMs);
    } catch {
      // Unexpected analysis exceptions leave the run recoverable on next startup.
    } finally {
      if (activeAnalysisAbort === controller) activeAnalysisAbort = undefined;
    }
  }

  async function wait(ms: number): Promise<void> {
    if (stopRequested || lockLost) return;
    sleepAbort = new AbortController();
    try {
      await (dependencies.sleep ?? defaultSleep)(ms, sleepAbort.signal);
    } finally {
      sleepAbort = undefined;
    }
  }

  async function stop(): Promise<void> {
    stopRequested = true;
    sleepAbort?.abort();
    if (startPromise && !loopPromise) {
      const result = await startPromise;
      if (result.kind === "started") await result.stop();
      else await cleanup();
      return;
    }
    if (loopPromise) await loopPromise;
    else await cleanup();
  }

  async function cleanup(): Promise<void> {
    if (heartbeat) {
      (dependencies.clearInterval ?? clearInterval)(heartbeat);
      heartbeat = undefined;
    }
    for (const [signal, handler] of shutdownHandlers) process.off(signal, handler);
    shutdownHandlers.clear();
    await releaseWorkerLock(lockLost);
  }

  async function releaseWorkerLock(discard = false): Promise<void> {
    const lock = workerLock;
    workerLock = undefined;
    workerClient = undefined;
    lockSession = undefined;
    await lock?.release(discard);
  }

  function installShutdownHandlers(): void {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const handler = () => { void stop(); };
      shutdownHandlers.set(signal, handler);
      process.once(signal, handler);
    }
  }

  return { start, stop };
}

class WorkerRunError extends Error {
  constructor(readonly code: IndexingFailureCode) {
    super(code);
  }
}

function mapGitHubError(error: GitHubApiError): IndexingFailureCode {
  if (error.code === "rate_limited") return "github_rate_limited";
  if (error.code === "timeout") return "github_timeout";
  if (["truncated_tree", "blob_too_large", "response_too_large"].includes(error.code)) {
    return "repository_too_large";
  }
  if (error.code === "invalid_response" || error.code === "empty_repository") {
    return "invalid_repository_tree";
  }
  return "github_unavailable";
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function createDefaultDependencies(): WorkerDependencies {
  const pool = getPool();
  return {
    pool,
    createGitHubClient: (signal) => createGitHubClient({ signal }),
    claim: (client) => claimNextQueuedIndexingJob({ client }),
    async recover(session) {
      const indexing = await recoverInterruptedRunningJobs(session);
      if (indexing.kind !== "recovered") return indexing;
      // The analysis subsystem must not prevent repository indexing from starting.
      // A failed analysis recovery is retried on a later process start; ownership is
      // still verified by the helper before any mutation.
      const analysis = await recoverInterruptedAnalysisRuns(session);
      if (analysis.kind === "worker_lock_lost") return { kind: "worker_lock_not_held" };
      return {
        kind: "recovered",
        jobsFailed: indexing.jobsFailed + (analysis.kind === "recovered" ? analysis.failed : 0),
      };
    },
    claimAnalysis: (session) => claimNextQueuedAnalysisRun({ workerSession: session }),
    reconcileAnalysis: (session) => reconcileSuccessfulSnapshots({ workerSession: session }),
    processAnalysis: (run, session, signal, analysisDeadline) =>
      processClaimedAnalysisRun(run, session, signal, undefined, analysisDeadline),
    setFileTotal: (jobId, total, client) => setIndexingJobFileTotal(jobId, total, { client }),
    persistBatch: (jobId, files, processedCount, client) =>
      persistIndexingFileBatch(jobId, files, processedCount, { client }),
    complete: (jobId, client) => completeIndexingJob(jobId, { client }),
    fail: (jobId, code, client) => failIndexingJob(jobId, code, { client }),
    async loadRepository(repositoryId, client) {
      const result = await client.query<{ owner: string; name: string }>(
        "SELECT owner, name FROM repositories WHERE id = $1",
        [repositoryId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return parseRepositoryUrl(`https://github.com/${row.owner}/${row.name}`);
    },
  };
}

let processWorker: ReturnType<typeof createIndexingWorker> | undefined;
let processWorkerStart: Promise<WorkerStartResult> | undefined;

/** Process-wide idempotent entry point used by the Next.js instrumentation hook. */
export function startIndexingWorker(): Promise<WorkerStartResult> {
  try {
    if (!processWorker) processWorker = createIndexingWorker();
    processWorkerStart ??= processWorker.start().then((result) => {
      if (result.kind !== "started") {
        processWorker = undefined;
        processWorkerStart = undefined;
      }
      return result;
    });
    return processWorkerStart;
  } catch {
    processWorker = undefined;
    processWorkerStart = undefined;
    return Promise.resolve({ kind: "database_failure" });
  }
}

export async function stopIndexingWorker(): Promise<void> {
  const worker = processWorker;
  if (!worker) return;
  await worker.stop();
  processWorker = undefined;
  processWorkerStart = undefined;
}
