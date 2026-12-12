import type { ClientApiResult } from "./repositories";
import { isAnalysisActive, type AnalysisStatus } from "./analysis-explorer";

export interface AnalysisMonitorOptions {
  poll: (signal: AbortSignal) => Promise<ClientApiResult<AnalysisStatus>>;
  onResult(result: ClientApiResult<AnalysisStatus>): void;
  onTimeout(): void;
  intervalMs?: number;
  maxRetryMs?: number;
  maxDurationMs?: number;
}

/** Sequential, cancellable polling; monitoring timeout never mutates analysis status. */
export function startAnalysisMonitor(options: AnalysisMonitorOptions): () => void {
  const intervalMs = options.intervalMs ?? 1_500;
  const maxRetryMs = options.maxRetryMs ?? 8_000;
  const maxDurationMs = options.maxDurationMs ?? 10 * 60_000;
  const started = Date.now();
  let failures = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;

  const schedule = (delay: number) => {
    if (stopped) return;
    if (Date.now() - started + delay >= maxDurationMs) {
      stopped = true;
      options.onTimeout();
      return;
    }
    timer = setTimeout(() => void pollOnce(), delay);
  };
  const pollOnce = async () => {
    if (stopped || request) return;
    request = new AbortController();
    const current = request;
    let result: ClientApiResult<AnalysisStatus>;
    try { result = await options.poll(current.signal); }
    catch { result = { ok: false, code: "network_error", message: "Analysis status could not be loaded." }; }
    if (stopped || current.signal.aborted || request !== current) return;
    request = undefined;
    options.onResult(result);
    if (result.ok) {
      failures = 0;
      if (isAnalysisActive(result.value)) schedule(intervalMs);
    } else if (result.code !== "aborted") {
      failures += 1;
      schedule(Math.min(maxRetryMs, intervalMs * 2 ** Math.min(failures, 4)));
    }
  };
  void pollOnce();
  return () => { stopped = true; if (timer) clearTimeout(timer); request?.abort(); request = undefined; };
}
