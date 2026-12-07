import type { ClientApiResult, ClientIndexingJob } from "./repositories";

export const INDEXING_POLL_INTERVAL_MS = 1_500;
export const INDEXING_MONITOR_TIMEOUT_MS = 10 * 60 * 1_000;
export const INDEXING_MAX_BACKOFF_MS = 8_000;

export type IndexingMonitorPhase = "loading" | "monitoring" | "terminal" | "timeout";

export interface IndexingMonitorState {
  phase: IndexingMonitorPhase;
  job: ClientIndexingJob | null;
  pollingError: boolean;
}

export interface IndexingMonitorOptions {
  pollIntervalMs?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
  fetchJob(jobId: string, signal: AbortSignal): Promise<ClientApiResult<ClientIndexingJob>>;
  onState(state: IndexingMonitorState): void;
  onTerminal?(job: ClientIndexingJob): void;
}

/** Sequential, abortable monitor for a single job. Poll failures never mutate job status. */
export function createIndexingMonitor(jobId: string, options: IndexingMonitorOptions) {
  const pollIntervalMs = options.pollIntervalMs ?? INDEXING_POLL_INTERVAL_MS;
  const maxBackoffMs = options.maxBackoffMs ?? INDEXING_MAX_BACKOFF_MS;
  const timeoutMs = options.timeoutMs ?? INDEXING_MONITOR_TIMEOUT_MS;
  let stopped = false;
  let inFlight = false;
  let consecutiveFailures = 0;
  let retryRequested = false;
  let latestJob: ClientIndexingJob | null = null;
  let requestController: AbortController | null = null;
  let delayTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  const emit = (phase: IndexingMonitorPhase, pollingError: boolean) => {
    if (!stopped || phase === "timeout") options.onState({ phase, job: latestJob, pollingError });
  };

  function stopTimers() {
    if (delayTimer !== null) clearTimeout(delayTimer);
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    delayTimer = null;
    timeoutTimer = null;
  }

  async function poll() {
    if (stopped || inFlight) return;
    inFlight = true;
    const controller = new AbortController();
    requestController = controller;
    let pollingError = false;
    let terminalJob: ClientIndexingJob | null = null;
    try {
      const result = await options.fetchJob(jobId, controller.signal);
      if (stopped || controller.signal.aborted) return;
      if (!result.ok || result.value.id !== jobId) {
        pollingError = true;
        consecutiveFailures += 1;
      } else {
        latestJob = result.value;
        consecutiveFailures = 0;
        if (latestJob.status === "succeeded" || latestJob.status === "failed") terminalJob = latestJob;
      }
    } catch {
      if (stopped || controller.signal.aborted) return;
      pollingError = true;
      consecutiveFailures += 1;
    } finally {
      inFlight = false;
      if (requestController === controller) requestController = null;
    }

    if (stopped) return;
    if (terminalJob) {
      stopped = true;
      stopTimers();
      options.onState({ phase: "terminal", job: terminalJob, pollingError: false });
      options.onTerminal?.(terminalJob);
      return;
    }

    emit(latestJob ? "monitoring" : "loading", pollingError);
    const delay = retryRequested ? 0 : pollingError
      ? Math.min(pollIntervalMs * 2 ** (consecutiveFailures - 1), maxBackoffMs)
      : pollIntervalMs;
    retryRequested = false;
    delayTimer = setTimeout(() => {
      delayTimer = null;
      void poll();
    }, delay);
  }

  return {
    start() {
      if (stopped || timeoutTimer !== null || inFlight) return;
      timeoutTimer = setTimeout(() => {
        if (stopped) return;
        stopped = true;
        if (delayTimer !== null) clearTimeout(delayTimer);
        delayTimer = null;
        requestController?.abort();
        emit("timeout", false);
      }, timeoutMs);
      void poll();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      stopTimers();
      requestController?.abort();
    },
    retryNow() {
      if (stopped) return;
      if (inFlight) {
        retryRequested = true;
        return;
      }
      if (delayTimer !== null) clearTimeout(delayTimer);
      delayTimer = null;
      retryRequested = false;
      void poll();
    },
  };
}
