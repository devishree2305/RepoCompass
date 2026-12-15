import { fetchAnalysisStatus, selectPublishedRun, type AnalysisRun, type AnalysisStatus } from "./analysis-explorer";
import { startAnalysisMonitor } from "./analysis-monitor";

export interface AnalysisContextState {
  status: AnalysisStatus | null;
  statusError: string;
  run: AnalysisRun | null;
}

export const emptyAnalysisContext: AnalysisContextState = { status: null, statusError: "", run: null };

export function createAnalysisContext(
  repositoryId: string,
  snapshotId: string,
  onChange: (state: AnalysisContextState) => void,
  fetchStatus = fetchAnalysisStatus,
) {
  let state = emptyAnalysisContext;
  let override: string | null = null;
  let stop: (() => void) | undefined;
  let disposed = false;

  function retryStatus() {
    if (disposed) return;
    stop?.();
    stop = startAnalysisMonitor({
      poll: (signal) => fetchStatus(repositoryId, snapshotId, signal),
      onResult(result) {
        if (result.ok) {
          const selected = override ? selectPublishedRun(result.value, override) : null;
          if (!selected) override = null;
          state = { status: result.value, statusError: "", run: selected ?? selectPublishedRun(result.value, null) };
        } else {
          if (result.code === "aborted") return;
          state = { ...state, statusError: result.message };
        }
        onChange(state);
      },
      onTimeout() {
        state = { ...state, statusError: "Monitoring paused after 10 minutes. The analysis may still be running." };
        onChange(state);
      },
    });
  }

  return {
    retryStatus,
    selectRun(runId: string) {
      if (disposed) return;
      const run = selectPublishedRun(state.status, runId);
      if (!run) return;
      override = run.id;
      state = { ...state, run };
      onChange(state);
    },
    dispose() {
      disposed = true;
      stop?.();
    },
  };
}
