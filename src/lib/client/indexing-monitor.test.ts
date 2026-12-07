import { afterEach, describe, expect, it, vi } from "vitest";
import { createIndexingMonitor, INDEXING_POLL_INTERVAL_MS } from "./indexing-monitor";
import type { ClientApiResult, ClientIndexingJob } from "./repositories";

const makeJob = (status: ClientIndexingJob["status"], overrides: Partial<ClientIndexingJob> = {}): ClientIndexingJob => ({
  id: "job-id", repositoryId: "repo-id", repository: { canonicalFullName: "octocat/repo" },
  status, requestedRef: "main", commitSha: "abc123", createdAt: "2026-01-01T00:00:00.000000Z",
  startedAt: status === "queued" ? null : "2026-01-01T00:00:01.000000Z",
  finishedAt: status === "succeeded" || status === "failed" ? "2026-01-01T00:00:03.000000Z" : null,
  filesTotal: 4, filesProcessed: status === "succeeded" ? 4 : 2,
  progressPercent: status === "succeeded" ? 100 : 50, error: null, ...overrides,
});

const success = (job: ClientIndexingJob): ClientApiResult<ClientIndexingJob> => ({ ok: true, value: job });
const failure: ClientApiResult<ClientIndexingJob> = { ok: false, code: "service_unavailable", message: "temporarily unavailable" };
const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };

describe("createIndexingMonitor", () => {
  afterEach(() => vi.useRealTimers());

  it("polls sequentially until a terminal success and then stops", async () => {
    vi.useFakeTimers();
    const onState = vi.fn();
    const onTerminal = vi.fn();
    const fetchJob = vi.fn<() => Promise<ClientApiResult<ClientIndexingJob>>>()
      .mockResolvedValueOnce(success(makeJob("running")))
      .mockResolvedValueOnce(success(makeJob("succeeded")));
    const monitor = createIndexingMonitor("job-id", { fetchJob, onState, onTerminal });
    monitor.start();
    await flush();
    expect(fetchJob).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenLastCalledWith({ phase: "monitoring", job: expect.objectContaining({ status: "running" }), pollingError: false });
    await vi.advanceTimersByTimeAsync(INDEXING_POLL_INTERVAL_MS - 1);
    expect(fetchJob).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(onState).toHaveBeenLastCalledWith({ phase: "terminal", job: expect.objectContaining({ status: "succeeded" }), pollingError: false });
    expect(onTerminal).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(INDEXING_POLL_INTERVAL_MS * 3);
    expect(fetchJob).toHaveBeenCalledTimes(2);
  });

  it("keeps the last real job state when polling fails instead of marking it failed", async () => {
    vi.useFakeTimers();
    const onState = vi.fn();
    const fetchJob = vi.fn<() => Promise<ClientApiResult<ClientIndexingJob>>>()
      .mockResolvedValueOnce(success(makeJob("running")))
      .mockResolvedValueOnce(failure);
    const monitor = createIndexingMonitor("job-id", { fetchJob, onState, pollIntervalMs: 100 });
    monitor.start(); await flush();
    await vi.advanceTimersByTimeAsync(100); await flush();
    expect(onState).toHaveBeenLastCalledWith({ phase: "monitoring", job: expect.objectContaining({ status: "running" }), pollingError: true });
    monitor.stop();
  });

  it("applies exponential backoff bounded by the configured maximum", async () => {
    vi.useFakeTimers();
    const fetchJob = vi.fn<() => Promise<ClientApiResult<ClientIndexingJob>>>().mockResolvedValue(failure);
    const monitor = createIndexingMonitor("job-id", {
      fetchJob, onState: vi.fn(), pollIntervalMs: 100, maxBackoffMs: 250, timeoutMs: 5_000,
    });
    monitor.start(); await flush();
    expect(fetchJob).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(fetchJob).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); await flush();
    expect(fetchJob).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(199);
    expect(fetchJob).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); await flush();
    expect(fetchJob).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(249);
    expect(fetchJob).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1); await flush();
    expect(fetchJob).toHaveBeenCalledTimes(4);
    monitor.stop();
  });

  it("retries immediately on demand without adding a second overlapping request", async () => {
    vi.useFakeTimers();
    const fetchJob = vi.fn<() => Promise<ClientApiResult<ClientIndexingJob>>>()
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(success(makeJob("running")))
      .mockResolvedValueOnce(success(makeJob("succeeded")));
    const monitor = createIndexingMonitor("job-id", { fetchJob, onState: vi.fn(), onTerminal: vi.fn(), pollIntervalMs: 1_000 });
    monitor.start(); await flush();
    monitor.retryNow(); await flush();
    expect(fetchJob).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchJob).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); await flush();
    expect(fetchJob).toHaveBeenCalledTimes(3);
  });

  it("never overlaps a pending request with another poll", async () => {
    vi.useFakeTimers();
    let active = 0;
    let maxActive = 0;
    let resolveRequest: ((result: ClientApiResult<ClientIndexingJob>) => void) | undefined;
    const fetchJob = vi.fn(() => new Promise<ClientApiResult<ClientIndexingJob>>((resolve) => {
      active += 1; maxActive = Math.max(maxActive, active);
      resolveRequest = (result) => { active -= 1; resolve(result); };
    }));
    const monitor = createIndexingMonitor("job-id", { fetchJob, onState: vi.fn(), pollIntervalMs: 100 });
    monitor.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchJob).toHaveBeenCalledTimes(1);
    resolveRequest?.(success(makeJob("running")));
    await flush();
    await vi.advanceTimersByTimeAsync(100); await flush();
    expect(maxActive).toBe(1);
    expect(fetchJob).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it("aborts an obsolete request and ignores its stale terminal response", async () => {
    vi.useFakeTimers();
    let resolveRequest: ((result: ClientApiResult<ClientIndexingJob>) => void) | undefined;
    let requestSignal: AbortSignal | undefined;
    const onState = vi.fn();
    const onTerminal = vi.fn();
    const fetchJob = vi.fn((_jobId: string, signal: AbortSignal) => {
      requestSignal = signal;
      return new Promise<ClientApiResult<ClientIndexingJob>>((resolve) => { resolveRequest = resolve; });
    });
    const monitor = createIndexingMonitor("old-job", { fetchJob, onState, onTerminal });
    monitor.start();
    monitor.stop();
    expect(requestSignal?.aborted).toBe(true);
    resolveRequest?.(success(makeJob("succeeded", { id: "old-job" })));
    await flush();
    expect(onState).not.toHaveBeenCalled();
    expect(onTerminal).not.toHaveBeenCalled();
  });

  it("ends monitoring at the bounded timeout without marking a job failed", async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    const onState = vi.fn();
    const onTerminal = vi.fn();
    const fetchJob = vi.fn((_jobId: string, signal: AbortSignal) => {
      requestSignal = signal;
      return new Promise<ClientApiResult<ClientIndexingJob>>(() => undefined);
    });
    const monitor = createIndexingMonitor("job-id", { fetchJob, onState, onTerminal, timeoutMs: 500 });
    monitor.start();
    await vi.advanceTimersByTimeAsync(500);
    expect(requestSignal?.aborted).toBe(true);
    expect(onState).toHaveBeenLastCalledWith({ phase: "timeout", job: null, pollingError: false });
    expect(onTerminal).not.toHaveBeenCalled();
  });

  it("stops immediately on terminal failure while preserving the API failure code", async () => {
    vi.useFakeTimers();
    const failedJob = makeJob("failed", { error: { code: "github_timeout", message: "A GitHub request timed out during indexing." } });
    const fetchJob = vi.fn<() => Promise<ClientApiResult<ClientIndexingJob>>>().mockResolvedValue(success(failedJob));
    const onState = vi.fn();
    const onTerminal = vi.fn();
    const monitor = createIndexingMonitor("job-id", { fetchJob, onState, onTerminal });
    monitor.start(); await flush();
    expect(onState).toHaveBeenLastCalledWith({ phase: "terminal", job: failedJob, pollingError: false });
    expect(onTerminal).toHaveBeenCalledWith(failedJob);
    expect(vi.getTimerCount()).toBe(0);
  });
});
