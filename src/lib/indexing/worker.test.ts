import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { GitHubApiError, type GitHubTreeEntry } from "../github/client";
import { parseRepositoryUrl } from "../github/repository-url";
import type { ClaimedIndexingJob, RecoverInterruptedJobsResult } from "./lifecycle";
import type { ClaimedAnalysisRun } from "../analysis/persistence";
import type { LogicRun } from "../logic/persistence";
import { logicVersions } from "../logic/persistence-validation";
import { createIndexingWorker, WORKER_LIMITS, type LogicQueueDependencies } from "./worker";

const jobId = "9be2fc31-3bf1-4333-9b8f-1b343b9c21e3";
const repositoryId = "e7c3f202-566b-4f6d-a360-e452ea408862";
const commitSha = "a".repeat(40);
const treeSha = "b".repeat(40);
const blobSha = "c".repeat(40);
const repository = parseRepositoryUrl("https://github.com/example/project");
const metadata = { githubRepoId: 123, owner: repository.owner, name: repository.repository,
  canonicalFullName: repository.canonicalFullName, defaultBranch: "main", description: null };

function job(overrides: Partial<ClaimedIndexingJob> = {}): ClaimedIndexingJob {
  return {
    id: jobId,
    repositoryId,
    requestedRef: "main",
    commitSha,
    status: "running",
    filesTotal: null,
    filesProcessed: 0,
    ...overrides,
  };
}

function analysisJob(id = "a9e6247a-83de-46cf-bd2f-c3b6c5622340"): ClaimedAnalysisRun {
  return { id, repositoryId, snapshotId: jobId, pipelineVersion: "repo-analysis-m6.4.0", parserVersion: "typescript-5.9.3", status: "running", attemptCount: 1, filesTotal: 0, filesProcessed: 0, filesAnalyzed: 0, filesSkipped: 0, symbolsTotal: 0, referencesTotal: 0, coverageComplete: false, coverageReasons: [], coverageReport: null, failureCode: null };
}

function logicJob(): LogicRun {
  return { id: "e607be26-1b6c-4fbf-a51d-81331186f564", repositoryId, snapshotId: jobId, ...logicVersions("java"),
    status: "running", attemptCount: 1, eligibleFilesTotal: 0, filesTotal: 0, filesProcessed: 0, functionsTotal: 0,
    sourceBytes: 0, astNodesVisited: 0, resultBytes: 0, elapsedMs: 0, coverageReasons: [], failureCode: null };
}

function entry(path: string, sha = blobSha, size = 4): GitHubTreeEntry {
  return { path, mode: "100644", type: "blob", sha, size };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for worker test condition.");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function fixture(options: {
  jobs?: ClaimedIndexingJob[];
  analysisJobs?: ClaimedAnalysisRun[];
  entries?: GitHubTreeEntry[];
  bytesBySha?: Map<string, Buffer>;
  lockAcquired?: boolean;
  lockHeld?: () => boolean;
  claimFailureOnce?: boolean;
  getBlob?: (signal: AbortSignal, sha: string) => Promise<Buffer>;
  processAnalysisImpl?: (run: ClaimedAnalysisRun, session: import("./lifecycle").AcquiredWorkerLockSession, signal: AbortSignal, deadlineMs: number) => Promise<import("../analysis/worker").ProcessAnalysisResult>;
  deadlineMs?: number;
  concurrency?: number;
  logicJobs?: LogicRun[];
  processLogicImpl?: LogicQueueDependencies["process"];
  recoverLogicImpl?: LogicQueueDependencies["recover"];
} = {}) {
  const events: string[] = [];
  let held = options.lockHeld ?? (() => true);
  let tick: (() => void) | undefined;
  let claimFailed = false;
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn(async (sql: string) => {
      events.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: options.lockAcquired ?? true }], rowCount: 1 };
      if (sql.includes("FROM pg_locks")) return { rows: [{ held: held() }], rowCount: 1 };
      return { rows: [{ unlocked: true }], rowCount: 1 };
    }),
    release: vi.fn(),
  });
  const pool = { connect: vi.fn().mockResolvedValue(client), query: vi.fn() } as unknown as Pick<Pool, "connect" | "query">;
  const jobs = [...(options.jobs ?? [job()])];
  const analysisJobs = [...(options.analysisJobs ?? [])];
  const claim = vi.fn(async () => {
    events.push("claim");
    if (options.claimFailureOnce && !claimFailed) {
      claimFailed = true;
      throw new Error("private database error");
    }
    const next = jobs.shift();
    if (!next) events.push("queue-empty");
    return next ? { kind: "claimed" as const, job: next } : { kind: "empty" as const };
  });
  const claimAnalysis = vi.fn(async () => {
    events.push("claim-analysis");
    const next = analysisJobs.shift();
    return next ? { kind: "claimed" as const, run: next } : { kind: "empty" as const };
  });
  const reconcileAnalysis = vi.fn(async () => ({ kind: "reconciled" as const, examined: 0, scheduled: 0 }));
  const processAnalysis = vi.fn(options.processAnalysisImpl ?? (async () => { events.push("process-analysis"); return "completed" as const; }));
  const logicJobs = [...(options.logicJobs ?? [])];
  const recoverLogic = vi.fn(options.recoverLogicImpl ?? (async () => ({ kind: "ok" as const, value: null })));
  const reconcileLogic = vi.fn(async () => ({ kind: "ok" as const, value: { examined: 0, scheduled: 0 } }));
  const claimLogic = vi.fn(async () => {
    events.push("claim-logic");
    const next = logicJobs.shift();
    return next ? { kind: "ok" as const, value: next } : { kind: "empty" as const };
  });
  const processLogic = vi.fn(options.processLogicImpl ?? (async () => { events.push("process-logic"); return "completed" as const; }));
  const content = Buffer.from("okay", "utf8");
  const bytesBySha = options.bytesBySha ?? new Map([[blobSha, content]]);
  const github = {
    getRepository: vi.fn(async () => metadata),
    resolveCommit: vi.fn(async (_repo, _branch, ref) => ({ sha: String(ref), treeSha })),
    getRecursiveTree: vi.fn(async () => ({ sha: treeSha, entries: options.entries ?? [entry("src/index.ts")] })),
    getBlob: vi.fn(async (_repo, sha: string, opts: { signal?: AbortSignal }) => {
      if (options.getBlob) return options.getBlob(opts.signal!, sha);
      const bytes = bytesBySha.get(sha);
      if (!bytes) throw new GitHubApiError("blob_not_found");
      return bytes;
    }),
  };
  const recover = vi.fn(async (): Promise<RecoverInterruptedJobsResult> => ({ kind: "recovered", jobsFailed: 0 }));
  const setFileTotal = vi.fn(async () => ({ kind: "updated" as const }));
  const persistBatch = vi.fn(async () => ({ kind: "updated" as const, filesInserted: 1, filesProcessed: 1 }));
  const complete = vi.fn(async () => { events.push("complete-indexing"); return { kind: "updated" as const }; });
  const fail = vi.fn(async () => ({ kind: "updated" as const }));
  const createClient = vi.fn((signal: AbortSignal) => ({
    ...github,
    getBlob: (repo: typeof repository, sha: string, opts: { maxBytes: number; expectedSize?: number }) =>
      options.getBlob
        ? options.getBlob(signal, sha)
        : github.getBlob(repo, sha, { ...opts, signal }),
  }));
  const worker = createIndexingWorker({
    pool,
    createGitHubClient: createClient,
    claim,
    recover,
    claimAnalysis,
    reconcileAnalysis,
    processAnalysis,
    ...(options.logicJobs !== undefined ? { logic: { recover: recoverLogic, reconcile: reconcileLogic, claim: claimLogic, process: processLogic } } : {}),
    setFileTotal,
    persistBatch,
    complete,
    fail,
    loadRepository: vi.fn(async () => ({ repository, githubRepoId: String(metadata.githubRepoId) })),
    interval(callback) {
      tick = callback;
      return setInterval(() => undefined, 60_000);
    },
    clearInterval: (timer) => clearInterval(timer),
  }, {
    deadlineMs: options.deadlineMs ?? 5_000,
    concurrency: options.concurrency ?? 2,
    pollIntervalMs: 5,
    lockCheckIntervalMs: 60_000,
    installSignalHandlers: false,
  });
  return {
    worker, client, events, claim, claimAnalysis, reconcileAnalysis, processAnalysis, github, recover, setFileTotal, persistBatch, complete, fail, createClient,
    recoverLogic, reconcileLogic, claimLogic, processLogic,
    get tick() { return tick; },
    setLockHeld(value: boolean) { held = () => value; },
  };
}

describe("createIndexingWorker", () => {
  it("keeps logic disabled by default, without logic recovery, admission, claims or schema queries", async () => {
    const mock = fixture({ jobs: [], analysisJobs: [analysisJob()] });
    try {
      await mock.worker.start();
      await waitFor(() => mock.processAnalysis.mock.calls.length === 1);
      expect(mock.recoverLogic).not.toHaveBeenCalled();
      expect(mock.reconcileLogic).not.toHaveBeenCalled();
      expect(mock.claimLogic).not.toHaveBeenCalled();
      expect(mock.client.query.mock.calls.every(([sql]) => !String(sql).includes("logic_"))).toBe(true);
    } finally { await mock.worker.stop(); }
  });

  it("rotates indexing, analysis and logic under the same advisory lock when all queues have work", async () => {
    const mock = fixture({ jobs: [job(), job()], analysisJobs: [analysisJob(), analysisJob()], logicJobs: [logicJob(), logicJob()] });
    try {
      await mock.worker.start();
      await waitFor(() => mock.processLogic.mock.calls.length === 2);
      expect(mock.events.filter(event => ["complete-indexing", "process-analysis", "process-logic"].includes(event))).toEqual([
        "complete-indexing", "process-analysis", "process-logic", "complete-indexing", "process-analysis", "process-logic",
      ]);
      const session = mock.recoverLogic.mock.calls[0]?.[0];
      expect(session).toMatchObject({ client: mock.client });
      expect(mock.reconcileLogic).toHaveBeenCalledWith(session);
      expect(mock.claimLogic).toHaveBeenCalledWith(session);
      expect(mock.processLogic).toHaveBeenCalledWith(expect.objectContaining({ id: logicJob().id }), session, expect.any(AbortSignal), 60_000);
      expect(mock.recoverLogic.mock.invocationCallOrder[0]).toBeLessThan(mock.claimLogic.mock.invocationCallOrder[0]);
    } finally { await mock.worker.stop(); }
  });

  it("continues V1 work when enabled logic recovery is unavailable", async () => {
    const mock = fixture({ logicJobs: [logicJob()], recoverLogicImpl: async () => ({ kind: "database_failure" }) });
    try {
      await mock.worker.start();
      await waitFor(() => mock.complete.mock.calls.length > 0);
      expect(mock.recoverLogic).toHaveBeenCalled();
      expect(mock.claimLogic).not.toHaveBeenCalled();
      expect(mock.worker.isReady()).toBe(true);
    } finally { await mock.worker.stop(); }
  });

  it("cancels an active logic operation on shutdown and waits before releasing the lock", async () => {
    let active = false, aborted = false;
    const mock = fixture({ jobs: [], logicJobs: [logicJob()], processLogicImpl: async (_run, _session, signal) => {
      active = true;
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      aborted = signal.aborted;
      return "interrupted";
    } });
    await mock.worker.start();
    await waitFor(() => active);
    await mock.worker.stop();
    expect(aborted).toBe(true);
    expect(mock.client.release).toHaveBeenCalledOnce();
    expect(mock.processLogic).toHaveBeenCalledOnce();
  });

  it("aborts active logic and discards its session when the shared advisory lock is lost", async () => {
    let active = false, aborted = false;
    const mock = fixture({ jobs: [], logicJobs: [logicJob(), logicJob()], processLogicImpl: async (_run, _session, signal) => {
      active = true;
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      aborted = signal.aborted;
      return "worker_lock_lost";
    } });
    await mock.worker.start();
    await waitFor(() => active);
    mock.setLockHeld(false);
    mock.tick?.();
    await waitFor(() => mock.client.release.mock.calls.length > 0);
    expect(aborted).toBe(true);
    expect(mock.client.release).toHaveBeenCalledWith(true);
    expect(mock.processLogic).toHaveBeenCalledOnce();
    expect(mock.worker.isReady()).toBe(false);
    await mock.worker.stop();
  });
  it("sets and enforces the worker resource bounds", () => {
    expect(WORKER_LIMITS).toEqual({
      jobDeadlineMs: 300_000,
      fileFetchConcurrency: 4,
      idlePollMs: 1_000,
      lockCheckMs: 1_000,
      analysisDeadlineMs: 60_000,
      analysisReconcileEveryLoops: 5,
    });
    expect(() => fixture({ concurrency: 5 })).toThrow(RangeError);
    expect(() => fixture({ deadlineMs: 300_001 })).toThrow(RangeError);
  });

  it("acquires its dedicated advisory-lock session before recovery and processing", async () => {
    const mock = fixture();
    expect(mock.worker.isReady()).toBe(false);
    const result = await mock.worker.start();
    expect(result.kind).toBe("started");
    expect(mock.client.query.mock.calls[0][0]).toContain("pg_try_advisory_lock");
    expect(mock.recover).toHaveBeenCalledOnce();
    await waitFor(() => mock.claim.mock.calls.length > 0);
    expect(mock.worker.isReady()).toBe(true);
    expect(mock.recover.mock.invocationCallOrder[0]).toBeLessThan(mock.claim.mock.invocationCallOrder[0]);
    if (result.kind === "started") await result.stop();
    expect(mock.worker.isReady()).toBe(false);
  });

  it("alternates between ready indexing and analysis work without starving either queue", async () => {
    const mock = fixture({ jobs: [job(), job({ id: "79be2fc1-3bf1-4333-9b8f-1b343b9c21e4" })], analysisJobs: [analysisJob(), analysisJob("b9e6247a-83de-46cf-bd2f-c3b6c5622344")] });
    const result = await mock.worker.start();
    await waitFor(() => mock.complete.mock.calls.length === 2 && mock.processAnalysis.mock.calls.length === 2);
    const claims = mock.events.filter((event) => event === "claim" || event === "claim-analysis");
    expect(claims.slice(0, 4)).toEqual(["claim", "claim-analysis", "claim", "claim-analysis"]);
    expect(mock.reconcileAnalysis).toHaveBeenCalled();
    if (result.kind === "started") await result.stop();
  });

  it("keeps indexing available when analysis reconciliation or claiming fails", async () => {
    const mock = fixture({ jobs: [job(), job({ id: "79be2fc1-3bf1-4333-9b8f-1b343b9c21e4" })] });
    mock.reconcileAnalysis.mockRejectedValueOnce(new Error("private analysis schema failure"));
    mock.claimAnalysis.mockRejectedValueOnce(new Error("private analysis claim failure"));
    const result = await mock.worker.start();
    await waitFor(() => mock.complete.mock.calls.length === 2);
    expect(mock.fail).not.toHaveBeenCalled();
    if (result.kind === "started") await result.stop();
  });

  it("aborts active analysis immediately when advisory-lock ownership is lost", async () => {
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const mock = fixture({
      jobs: [],
      analysisJobs: [analysisJob()],
      processAnalysisImpl: async (_run, _session, signal) => new Promise((resolve) => {
        notifyStarted();
        signal.addEventListener("abort", () => resolve("interrupted"), { once: true });
      }),
    });
    const result = await mock.worker.start();
    await started;
    mock.setLockHeld(false);
    mock.tick?.();
    await waitFor(() => mock.client.release.mock.calls.length === 1);
    expect(mock.fail).not.toHaveBeenCalled();
    expect(mock.processAnalysis).toHaveBeenCalledOnce();
    expect(mock.client.release).toHaveBeenCalledWith(true);
    if (result.kind === "started") await result.stop();
  });

  it("does not recover or claim work when another process owns the lock", async () => {
    const mock = fixture({ lockAcquired: false });
    await expect(mock.worker.start()).resolves.toEqual({ kind: "already_running" });
    expect(mock.recover).not.toHaveBeenCalled();
    expect(mock.claim).not.toHaveBeenCalled();
    expect(mock.client.release).toHaveBeenCalledOnce();
    expect(mock.worker.isReady()).toBe(false);
  });

  it("deduplicates concurrent initialization and releases the lock on graceful stop", async () => {
    const mock = fixture({ jobs: [] });
    const [first, second] = await Promise.all([mock.worker.start(), mock.worker.start()]);
    expect(mock.client.query.mock.calls.filter(([sql]) => String(sql).includes("pg_try_advisory_lock"))).toHaveLength(1);
    expect(first.kind).toBe("started");
    expect(second).toBe(first);
    if (first.kind === "started") await first.stop();
    expect(mock.client.query.mock.calls.some(([sql]) => String(sql).includes("pg_advisory_unlock"))).toBe(true);
    expect(mock.client.release).toHaveBeenCalledOnce();
  });

  it("pins commit resolution to the stored SHA and persists selected content before success", async () => {
    const mock = fixture();
    const started = await mock.worker.start();
    await waitFor(() => mock.complete.mock.calls.length === 1);
    expect(mock.github.resolveCommit).toHaveBeenCalledWith(repository, null, commitSha);
    expect(mock.github.getRepository).toHaveBeenCalledTimes(2);
    expect(mock.github.getRepository).toHaveBeenNthCalledWith(1, repository);
    expect(mock.github.getRepository).toHaveBeenNthCalledWith(2, repository);
    expect(mock.github.getRepository.mock.invocationCallOrder[0]).toBeLessThan(mock.github.resolveCommit.mock.invocationCallOrder[0]);
    expect(mock.github.getRepository.mock.invocationCallOrder[1]).toBeGreaterThan(mock.persistBatch.mock.invocationCallOrder[0]);
    expect(mock.github.getRepository.mock.invocationCallOrder[1]).toBeLessThan(mock.complete.mock.invocationCallOrder[0]);
    expect(mock.github.getRecursiveTree).toHaveBeenCalledWith(repository, { sha: commitSha, treeSha });
    expect(mock.claim).toHaveBeenCalledWith(mock.client);
    expect(mock.setFileTotal).toHaveBeenCalledWith(jobId, 1, mock.client);
    expect(mock.persistBatch).toHaveBeenCalledWith(jobId, [expect.objectContaining({
      path: "src/index.ts",
      content: "okay",
      sizeBytes: 4,
    })], 1, mock.client);
    expect(mock.events.indexOf("queue-empty")).toBeGreaterThan(-1);
    expect(mock.fail).not.toHaveBeenCalled();
    if (started.kind === "started") await started.stop();
  });

  it("rejects a repository that has become private since submission before fetching any source", async () => {
    const mock = fixture();
    mock.github.getRepository.mockRejectedValueOnce(new GitHubApiError("repository_not_found", { statusCode: 404 }));
    try {
      await mock.worker.start();
      await waitFor(() => mock.fail.mock.calls.length === 1);
      expect(mock.fail).toHaveBeenCalledWith(jobId, "github_unavailable", mock.client);
      expect(mock.github.resolveCommit).not.toHaveBeenCalled();
      expect(mock.github.getRecursiveTree).not.toHaveBeenCalled();
      expect(mock.github.getBlob).not.toHaveBeenCalled();
      expect(mock.persistBatch).not.toHaveBeenCalled();
      expect(mock.complete).not.toHaveBeenCalled();
    } finally { await mock.worker.stop(); }
  });

  it("does not publish a snapshot when the public visibility recheck rejects the repository", async () => {
    const mock = fixture();
    mock.github.getRepository.mockResolvedValueOnce(metadata)
      .mockRejectedValueOnce(new GitHubApiError("repository_not_found", { statusCode: 404 }));
    try {
      await mock.worker.start();
      await waitFor(() => mock.fail.mock.calls.length === 1);
      expect(mock.github.getRepository).toHaveBeenCalledTimes(2);
      expect(mock.persistBatch).toHaveBeenCalledOnce();
      expect(mock.complete).not.toHaveBeenCalled();
      expect(mock.fail).toHaveBeenCalledWith(jobId, "github_unavailable", mock.client);
    } finally { await mock.worker.stop(); }
  });

  it.each(["replacement", "rename"] as const)("refuses a %s of the stored GitHub identity before publication", async (change) => {
    const mock = fixture();
    const changed = change === "replacement" ? { ...metadata, githubRepoId: 456 } : {
      ...metadata, name: "renamed", canonicalFullName: "example/renamed",
    };
    mock.github.getRepository.mockResolvedValueOnce(metadata).mockResolvedValueOnce(changed);
    try {
      await mock.worker.start();
      await waitFor(() => mock.fail.mock.calls.length === 1);
      expect(mock.complete).not.toHaveBeenCalled();
      expect(mock.fail).toHaveBeenCalledWith(jobId, "github_unavailable", mock.client);
    } finally { await mock.worker.stop(); }
  });

  it("counts binary or secret-screened files as processed without persisting their contents", async () => {
    const secret = Buffer.from(`const token = 'ghp_${"A".repeat(30)}';`);
    const mock = fixture({
      entries: [entry("src/token.ts", blobSha, secret.byteLength)],
      bytesBySha: new Map([[blobSha, secret]]),
    });
    const started = await mock.worker.start();
    await waitFor(() => mock.complete.mock.calls.length === 1);
    expect(mock.persistBatch).toHaveBeenCalledWith(jobId, [], 1, mock.client);
    expect(JSON.stringify(mock.persistBatch.mock.calls)).not.toContain("ghp_");
    if (started.kind === "started") await started.stop();
  });

  it("uses bounded concurrent batches and preserves earlier persisted batches on later failure", async () => {
    const secondSha = "d".repeat(40);
    let active = 0;
    let maximumActive = 0;
    const mock = fixture({
      entries: [entry("a.ts", blobSha), entry("b.ts", secondSha)],
      bytesBySha: new Map([[blobSha, Buffer.from("one!")], [secondSha, Buffer.from("two!")]]),
      concurrency: 1,
    });
    mock.github.getBlob.mockImplementation(async (_repo, sha: string) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await Promise.resolve();
      active -= 1;
      if (sha === secondSha) throw new GitHubApiError("rate_limited");
      return Buffer.from("one!");
    });
    const started = await mock.worker.start();
    await waitFor(() => mock.fail.mock.calls.length === 1);
    expect(maximumActive).toBe(1);
    expect(mock.persistBatch).toHaveBeenCalledTimes(1);
    expect(mock.fail).toHaveBeenCalledWith(jobId, "github_rate_limited", mock.client);
    expect(mock.complete).not.toHaveBeenCalled();
    if (started.kind === "started") await started.stop();
  });

  it("stops processing and leaves the active job for recovery if the advisory lock is lost", async () => {
    let notifyStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const mock = fixture({ getBlob: (_signal) => {
      notifyStarted?.();
      return new Promise<Buffer>((_resolve, reject) => {
        const abort = () => reject(new GitHubApiError("timeout"));
        _signal.addEventListener("abort", abort, { once: true });
        if (_signal.aborted) abort();
      });
    } });
    const started = await mock.worker.start();
    await fetchStarted;
    expect(mock.worker.isReady()).toBe(true);
    mock.setLockHeld(false);
    mock.tick?.();
    await waitFor(() => mock.client.release.mock.calls.length === 1);
    expect(mock.worker.isReady()).toBe(false);
    expect(mock.fail).not.toHaveBeenCalled();
    expect(mock.persistBatch).not.toHaveBeenCalled();
    expect(mock.complete).not.toHaveBeenCalled();
    if (started.kind === "started") await started.stop();
    expect(mock.client.release).toHaveBeenCalledWith(true);
  });

  it("aborts active fetches on a dedicated PostgreSQL socket error before the next heartbeat", async () => {
    let notifyStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const mock = fixture({ getBlob: (signal) => new Promise<Buffer>((_resolve, reject) => {
      notifyStarted();
      signal.addEventListener("abort", () => reject(new GitHubApiError("timeout")), { once: true });
    }) });
    try {
      await mock.worker.start();
      await fetchStarted;
      expect(mock.worker.isReady()).toBe(true);
      expect(() => mock.client.emit("error", new Error("private socket diagnostic"))).not.toThrow();
      expect(mock.worker.isReady()).toBe(false);
      await waitFor(() => mock.client.release.mock.calls.length === 1);
      expect(mock.client.release).toHaveBeenCalledWith(true);
      expect(mock.fail).not.toHaveBeenCalled();
      expect(mock.complete).not.toHaveBeenCalled();
    } finally {
      await mock.worker.stop();
    }
  });

  it("enforces the overall job deadline and records a sanitized timeout code", async () => {
    const mock = fixture({
      deadlineMs: 15,
      getBlob: (signal) => new Promise<Buffer>((_resolve, reject) => {
        const abort = () => reject(new GitHubApiError("timeout"));
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }),
    });
    const started = await mock.worker.start();
    await waitFor(() => mock.fail.mock.calls.length === 1);
    expect(mock.fail).toHaveBeenCalledWith(jobId, "indexing_timeout", mock.client);
    expect(mock.complete).not.toHaveBeenCalled();
    if (started.kind === "started") await started.stop();
  });

  it("graceful shutdown stops new claims and waits for the active job", async () => {
    let notifyStarted: (() => void) | undefined;
    let finishBlob: ((bytes: Buffer) => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const mock = fixture({ getBlob: () => {
      notifyStarted?.();
      return new Promise<Buffer>((resolve) => { finishBlob = resolve; });
    } });
    const started = await mock.worker.start();
    await fetchStarted;
    if (started.kind !== "started") throw new Error("Expected worker to start.");

    let stopped = false;
    const stopPromise = started.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(mock.worker.isReady()).toBe(false);
    finishBlob?.(Buffer.from("okay"));
    await stopPromise;

    expect(mock.complete).toHaveBeenCalledOnce();
    expect(mock.claim).toHaveBeenCalledOnce();
    expect(mock.client.query.mock.calls.some(([sql]) => String(sql).includes("pg_advisory_unlock"))).toBe(true);
  });

  it("releases the startup lock without claiming work when shutdown interrupts recovery", async () => {
    const mock = fixture({ jobs: [] });
    let notifyRecovery!: () => void;
    let finishRecovery!: () => void;
    const recoveryStarted = new Promise<void>(resolve => { notifyRecovery = resolve; });
    const pending = new Promise<void>(resolve => { finishRecovery = resolve; });
    mock.recover.mockImplementationOnce(async () => {
      notifyRecovery();
      await pending;
      return { kind: "recovered", jobsFailed: 0 };
    });

    const starting = mock.worker.start();
    await recoveryStarted;
    const stopping = mock.worker.stop();
    expect(mock.worker.isReady()).toBe(false);
    finishRecovery();

    await expect(starting).resolves.toEqual({ kind: "stopped" });
    await stopping;
    expect(mock.claim).not.toHaveBeenCalled();
    expect(mock.claimAnalysis).not.toHaveBeenCalled();
    expect(mock.client.query.mock.calls.some(([sql]) => String(sql).includes("pg_advisory_unlock"))).toBe(true);
    expect(mock.client.release).toHaveBeenCalledOnce();
  });

  it("does not process if startup recovery fails", async () => {
    const mock = fixture();
    mock.recover.mockResolvedValue({ kind: "database_failure" });
    await expect(mock.worker.start()).resolves.toEqual({ kind: "database_failure" });
    expect(mock.worker.isReady()).toBe(false);
    expect(mock.claim).not.toHaveBeenCalled();
    expect(mock.client.query.mock.calls.some(([sql]) => String(sql).includes("pg_advisory_unlock"))).toBe(true);
  });

  it.each(["reconciliation", "empty claim"] as const)("does not claim more work when shutdown interrupts %s", async (stage) => {
    let notifyStarted!: () => void;
    let finishPending!: () => void;
    const operationStarted = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const pending = new Promise<void>((resolve) => { finishPending = resolve; });
    const mock = fixture({ jobs: [] });
    if (stage === "reconciliation") {
      mock.reconcileAnalysis.mockImplementationOnce(async () => {
        notifyStarted();
        await pending;
        return { kind: "reconciled", examined: 0, scheduled: 0 };
      });
    } else {
      mock.claim.mockImplementationOnce(async () => {
        notifyStarted();
        await pending;
        return { kind: "empty" };
      });
    }
    await mock.worker.start();
    await operationStarted;
    const stopped = mock.worker.stop();
    finishPending();
    await stopped;

    expect(mock.claim).toHaveBeenCalledTimes(stage === "reconciliation" ? 0 : 1);
    expect(mock.claimAnalysis).not.toHaveBeenCalled();
  });

  it("reports stale lock ownership without running another worker SQL query", async () => {
    let notifyStarted!: () => void;
    let finishBlob!: (bytes: Buffer) => void;
    const fetchStarted = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const mock = fixture({ getBlob: () => new Promise<Buffer>((resolve) => {
      finishBlob = resolve;
      notifyStarted();
    }) });
    try {
      await mock.worker.start();
      await fetchStarted;
      const queries = mock.client.query.mock.calls.length;
      expect(mock.worker.isReady()).toBe(true);
      clock.mockReturnValue(181_001);
      expect(mock.worker.isReady()).toBe(false);
      expect(mock.client.query).toHaveBeenCalledTimes(queries);
      mock.tick?.();
      await waitFor(() => mock.worker.isReady());
    } finally {
      finishBlob?.(Buffer.from("okay"));
      await mock.worker.stop();
      clock.mockRestore();
    }
  });

  it("retries a transient claim error and shutdown prevents another queued claim", async () => {
    const mock = fixture({ jobs: [], claimFailureOnce: true });
    const started = await mock.worker.start();
    await waitFor(() => mock.claim.mock.calls.length >= 1);
    if (started.kind === "started") await started.stop();
    const claimsAtStop = mock.claim.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mock.claim).toHaveBeenCalledTimes(claimsAtStop);
  });
});
