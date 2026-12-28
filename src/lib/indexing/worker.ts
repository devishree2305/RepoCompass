import type { Pool, PoolClient } from "pg";
import { createGitHubClient, GitHubApiError } from "../github/client";
import { parseRepositoryUrl, type ParsedRepositoryUrl } from "../github/repository-url";
import { getPool } from "../db/pool";
import { classifyStartupFailure, reportStartupFailure } from "../db/startup-diagnostics";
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
import { LOGIC_LIMITS } from "../logic/contracts";
import {
  claimNextQueuedLogicRun, reconcileSuccessfulLogicSnapshots, recoverInterruptedLogicRun,
  type ClaimLogicRunResult, type LogicPersistenceResult, type LogicRun,
} from "../logic/persistence";
import { configuredLogicProfile, processClaimedLogicRun, type ProcessLogicResult } from "../logic/worker";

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
  getRepository: ReturnType<typeof createGitHubClient>["getRepository"];
  resolveCommit: ReturnType<typeof createGitHubClient>["resolveCommit"];
  getRecursiveTree: ReturnType<typeof createGitHubClient>["getRecursiveTree"];
  getBlob: ReturnType<typeof createGitHubClient>["getBlob"];
}

interface IndexingRepository {
  repository: ParsedRepositoryUrl;
  githubRepoId: string;
}

export interface WorkerDependencies {
  pool: Pick<Pool, "connect" | "query">;
  createGitHubClient(signal: AbortSignal): WorkerGitHubClient;
  claim(client: PoolClient): ReturnType<typeof claimNextQueuedIndexingJob>;
  recover(session: AcquiredWorkerLockSession): Promise<{ kind: "recovered"; jobsFailed: number } | { kind: "worker_lock_not_held" | "database_failure" }>;
  claimAnalysis(session: AcquiredWorkerLockSession): Promise<ClaimAnalysisRunResult>;
  reconcileAnalysis(session: AcquiredWorkerLockSession): Promise<ReconcileAnalysisResult>;
  processAnalysis(run: ClaimedAnalysisRun, session: AcquiredWorkerLockSession, signal: AbortSignal, deadlineMs: number): Promise<ProcessAnalysisResult>;
  /** Undefined is the disabled configuration; no logic schema calls are made. */
  logic?: LogicQueueDependencies;
  setFileTotal(jobId: string, total: number, client: PoolClient): ReturnType<typeof setIndexingJobFileTotal>;
  persistBatch(
    jobId: string,
    files: readonly IndexingFileBatchItem[],
    processedCount: number,
    client: PoolClient,
  ): ReturnType<typeof persistIndexingFileBatch>;
  complete(jobId: string, client: PoolClient): ReturnType<typeof completeIndexingJob>;
  fail(jobId: string, code: IndexingFailureCode, client: PoolClient): ReturnType<typeof failIndexingJob>;
  loadRepository(repositoryId: string, client: PoolClient): Promise<IndexingRepository | null>;
  sleep?(ms: number): Promise<void>;
  interval?(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval?(handle: ReturnType<typeof setInterval>): void;
}

export interface LogicQueueDependencies {
  recover(session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<LogicRun | null>>;
  reconcile(session: AcquiredWorkerLockSession): Promise<LogicPersistenceResult<{ examined: number; scheduled: number }>>;
  claim(session: AcquiredWorkerLockSession): Promise<ClaimLogicRunResult>;
  process(run: LogicRun, session: AcquiredWorkerLockSession, signal: AbortSignal, deadlineMs: number): Promise<ProcessLogicResult>;
}

export interface WorkerOptions {
  deadlineMs?: number;
  concurrency?: number;
  pollIntervalMs?: number;
  lockCheckIntervalMs?: number;
  analysisDeadlineMs?: number;
  logicDeadlineMs?: number;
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
  const logicDeadlineMs = options.logicDeadlineMs ?? LOGIC_LIMITS.elapsedMsPerRun;
  const logic = dependencies.logic;
  if (![deadlineMs, concurrency, pollIntervalMs, lockCheckIntervalMs, analysisDeadlineMs, logicDeadlineMs].every(Number.isSafeInteger) ||
      deadlineMs <= 0 || deadlineMs > WORKER_LIMITS.jobDeadlineMs ||
      concurrency <= 0 || concurrency > WORKER_LIMITS.fileFetchConcurrency ||
      pollIntervalMs <= 0 || lockCheckIntervalMs <= 0 || analysisDeadlineMs <= 0 || analysisDeadlineMs > ANALYSIS_WORKER_LIMITS.deadlineMs ||
      logicDeadlineMs <= 0 || logicDeadlineMs > LOGIC_LIMITS.elapsedMsPerRun) {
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
  let lastLockCheckAt: number | undefined;
  let activeJobAbort: AbortController | undefined;
  let activeAnalysisAbort: AbortController | undefined;
  let activeLogicAbort: AbortController | undefined;
  let logicRecoveryNeeded = logic !== undefined;
  let sleepAbort: AbortController | undefined;
  let lockCheckPromise: Promise<boolean> | undefined;
  const shutdownHandlers = new Map<NodeJS.Signals, () => void>();

  function start(): Promise<WorkerStartResult> {
    startPromise ??= initialize();
    return startPromise;
  }

  async function initialize(): Promise<WorkerStartResult> {
    try {
      const lockResult = await acquireIndexingWorkerLock(dependencies.pool, markLockLost);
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
      if (logic && !stopRequested) await recoverLogic();
      if (lockLost) {
        await releaseWorkerLock(true);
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
    } catch (error) {
      reportStartupFailure("worker_initialization", classifyStartupFailure(error));
      await releaseWorkerLock(true);
      return { kind: "database_failure" };
    }
  }

  async function monitorLock(): Promise<boolean> {
    if (lockLost || !lockSession) return false;
    if (lockCheckPromise) return lockCheckPromise;
    lockCheckPromise = lockSession.assertHeld()
      .then((held) => {
        if (!held) {
          if (!stopRequested && !lockLost) reportStartupFailure("readiness_lock_check", "lock_not_held");
          markLockLost();
        } else {
          lastLockCheckAt = performance.now();
        }
        return held;
      })
      .catch((error) => {
        if (!stopRequested && !lockLost) reportStartupFailure("readiness_lock_check", classifyStartupFailure(error));
        markLockLost();
        return false;
      })
      .finally(() => { lockCheckPromise = undefined; });
    return lockCheckPromise;
  }

  function markLockLost(): void {
    lockLost = true;
    stopRequested = true;
    activeJobAbort?.abort();
    activeAnalysisAbort?.abort();
    activeLogicAbort?.abort();
    sleepAbort?.abort();
  }

  async function runLoop(): Promise<void> {
    type Queue = "indexing" | "analysis" | "logic";
    const queues: Queue[] = logic ? ["indexing", "analysis", "logic"] : ["indexing", "analysis"];
    let preferred = 0;
    let loopsSinceReconcile = 0;
    let reconciliationDue = true;
    let logicReconciliationDue = true;
    let logicLoopsSinceReconcile = 0;
    try {
      while (!stopRequested && !lockLost) {
        if (!(await monitorLock())) break;
        if (stopRequested || lockLost) break;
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
        if (logic && !stopRequested && !lockLost && (logicReconciliationDue || logicLoopsSinceReconcile >= WORKER_LIMITS.analysisReconcileEveryLoops)) {
          if (logicRecoveryNeeded) await recoverLogic();
          if (!logicRecoveryNeeded && !stopRequested && !lockLost && lockSession) {
            try {
              const result = await logic.reconcile(lockSession);
              if (result.kind === "worker_lock_lost") markLockLost();
            } catch { /* Optional reconciliation is best-effort; V1 work continues. */ }
          }
          logicReconciliationDue = false;
          logicLoopsSinceReconcile = 0;
        }
        if (stopRequested || lockLost || !workerClient || !lockSession) break;
        let work: { queue: "indexing"; job: ClaimedIndexingJob } | { queue: "analysis"; job: ClaimedAnalysisRun } | { queue: "logic"; job: LogicRun } | undefined;
        for (let offset = 0; offset < queues.length; offset++) {
          if (stopRequested || lockLost) break;
          const queue = queues[(preferred + offset) % queues.length];
          try {
            if (queue === "indexing") {
              const result = await dependencies.claim(workerClient);
              if (result.kind === "claimed") work = { queue, job: result.job };
            } else if (queue === "analysis") {
              const result = await dependencies.claimAnalysis(lockSession);
              if (result.kind === "worker_lock_lost") markLockLost();
              else if (result.kind === "claimed") work = { queue, job: result.run };
            } else if (logic && !logicRecoveryNeeded) {
              const result = await logic.claim(lockSession);
              if (result.kind === "worker_lock_lost") markLockLost();
              else if (result.kind === "ok") work = { queue, job: result.value };
              else if (result.kind !== "empty") { logicRecoveryNeeded = true; logicReconciliationDue = true; }
            }
          } catch {
            if (queue === "logic") { logicRecoveryNeeded = true; logicReconciliationDue = true; }
            continue;
          }
          if (lockLost || work) break;
        }
        if (lockLost) break;
        loopsSinceReconcile += 1;
        logicLoopsSinceReconcile += 1;
        if (!work) {
          await wait(pollIntervalMs);
          continue;
        }
        preferred = (queues.indexOf(work.queue) + 1) % queues.length;
        if (work.queue === "indexing") {
          if (await processJob(work.job)) { reconciliationDue = true; logicReconciliationDue = true; }
        } else if (work.queue === "analysis") await processAnalysis(work.job);
        else if (await processLogic(work.job)) logicReconciliationDue = true;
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
      const stored = await dependencies.loadRepository(job.repositoryId, operationClient);
      assertWithinDeadline();
      if (!stored) throw new WorkerRunError("invalid_repository_tree");
      const { repository } = stored;
      const github = dependencies.createGitHubClient(controller.signal);
      await verifyPublicRepository(github, stored);
      assertWithinDeadline();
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
      // A public repository can become private or change identity after
      // submission or while blobs are fetched. Recheck before publication.
      await verifyPublicRepository(github, stored);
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

  async function recoverLogic(): Promise<void> {
    if (!logic || !lockSession) return;
    try {
      const result = await logic.recover(lockSession);
      if (result.kind === "worker_lock_lost") markLockLost();
      logicRecoveryNeeded = result.kind !== "ok";
    } catch { logicRecoveryNeeded = true; }
  }

  async function processLogic(run: LogicRun): Promise<boolean> {
    if (!logic || !lockSession) return false;
    const controller = new AbortController();
    activeLogicAbort = controller;
    if (stopRequested || lockLost) controller.abort();
    try {
      const result = await logic.process(run, lockSession, controller.signal, logicDeadlineMs);
      if (result === "worker_lock_lost") markLockLost();
      logicRecoveryNeeded = result === "failed" || result === "interrupted";
    } catch { logicRecoveryNeeded = true; }
    finally { if (activeLogicAbort === controller) activeLogicAbort = undefined; }
    return logicRecoveryNeeded;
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
    activeLogicAbort?.abort();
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

  // The readiness probe must never enqueue another SQL operation on the
  // worker's dedicated connection. Report only recent observed lock ownership.
  function isReady(): boolean {
    return !stopRequested && !lockLost && lockSession !== undefined &&
      lastLockCheckAt !== undefined && performance.now() - lastLockCheckAt <= Math.max(10_000, lockCheckIntervalMs * 3);
  }

  return { start, stop, isReady };
}

class WorkerRunError extends Error {
  constructor(readonly code: IndexingFailureCode) {
    super(code);
  }
}

async function verifyPublicRepository(github: WorkerGitHubClient, stored: IndexingRepository): Promise<void> {
  // getRepository rejects private repositories with the same error as missing
  // repositories. The numeric GitHub ID binds this URL to the stored entity.
  const metadata = await github.getRepository(stored.repository);
  const canonicalName = stored.repository.canonicalFullName;
  if (String(metadata.githubRepoId) !== stored.githubRepoId ||
      metadata.canonicalFullName !== canonicalName || `${metadata.owner}/${metadata.name}`.toLowerCase() !== canonicalName) {
    throw new WorkerRunError("github_unavailable");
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
  const logicProfile = configuredLogicProfile(process.env.REPOCOMPASS_LOGIC_PROFILE);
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
    ...(logicProfile ? { logic: {
      recover: recoverInterruptedLogicRun,
      reconcile: (session: AcquiredWorkerLockSession) => reconcileSuccessfulLogicSnapshots(logicProfile, session),
      claim: (session: AcquiredWorkerLockSession) => claimNextQueuedLogicRun(session, logicProfile),
      process: (run: LogicRun, session: AcquiredWorkerLockSession, signal: AbortSignal, logicDeadline: number) =>
        processClaimedLogicRun(run, session, signal, undefined, logicDeadline),
    } } : {}),
    setFileTotal: (jobId, total, client) => setIndexingJobFileTotal(jobId, total, { client }),
    persistBatch: (jobId, files, processedCount, client) =>
      persistIndexingFileBatch(jobId, files, processedCount, { client }),
    complete: (jobId, client) => completeIndexingJob(jobId, { client }),
    fail: (jobId, code, client) => failIndexingJob(jobId, code, { client }),
    async loadRepository(repositoryId, client) {
      const result = await client.query<{ owner: string; name: string; githubRepoId: string }>(
        'SELECT owner, name, github_repo_id::text AS "githubRepoId" FROM repositories WHERE id = $1',
        [repositoryId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        repository: parseRepositoryUrl(`https://github.com/${row.owner}/${row.name}`),
        githubRepoId: row.githubRepoId,
      };
    },
  };
}

// Instrumentation and Route Handlers can be compiled into separate Next.js
// modules. Share the actual worker reference within the Node.js process.
const workerState = globalThis as typeof globalThis & {
  __repoCompassIndexingWorker?: ReturnType<typeof createIndexingWorker>;
  __repoCompassIndexingWorkerStart?: Promise<WorkerStartResult>;
};

/** Process-wide idempotent entry point used by the Next.js instrumentation hook. */
export function startIndexingWorker(): Promise<WorkerStartResult> {
  try {
    if (!workerState.__repoCompassIndexingWorker) workerState.__repoCompassIndexingWorker = createIndexingWorker();
    workerState.__repoCompassIndexingWorkerStart ??= workerState.__repoCompassIndexingWorker.start().then((result) => {
      if (result.kind !== "started") {
        workerState.__repoCompassIndexingWorker = undefined;
        workerState.__repoCompassIndexingWorkerStart = undefined;
      }
      return result;
    });
    return workerState.__repoCompassIndexingWorkerStart;
  } catch (error) {
    reportStartupFailure("pool_configuration", classifyStartupFailure(error));
    workerState.__repoCompassIndexingWorker = undefined;
    workerState.__repoCompassIndexingWorkerStart = undefined;
    return Promise.resolve({ kind: "database_failure" });
  }
}

export function isIndexingWorkerReady(): boolean {
  return workerState.__repoCompassIndexingWorker?.isReady() ?? false;
}

export async function stopIndexingWorker(): Promise<void> {
  const worker = workerState.__repoCompassIndexingWorker;
  if (!worker) return;
  await worker.stop();
  if (workerState.__repoCompassIndexingWorker === worker) {
    workerState.__repoCompassIndexingWorker = undefined;
    workerState.__repoCompassIndexingWorkerStart = undefined;
  }
}
