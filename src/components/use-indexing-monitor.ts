"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createIndexingMonitor, type IndexingMonitorState } from "../lib/client/indexing-monitor";
import { fetchIndexingJob, type ClientIndexingJob } from "../lib/client/repositories";

const INITIAL_STATE: IndexingMonitorState = { phase: "loading", job: null, pollingError: false };

export function useIndexingMonitor(jobId: string, onTerminal: (jobId: string) => void, onJobUpdate: (job: ClientIndexingJob) => void) {
  const [state, setState] = useState(INITIAL_STATE);
  const [generation, setGeneration] = useState(0);
  const monitorRef = useRef<ReturnType<typeof createIndexingMonitor> | null>(null);

  useEffect(() => {
    const monitor = createIndexingMonitor(jobId, {
      fetchJob: fetchIndexingJob,
      onState: (nextState) => {
        setState(nextState);
        if (nextState.job) onJobUpdate(nextState.job);
      },
      onTerminal: () => onTerminal(jobId),
    });
    monitorRef.current = monitor;
    monitor.start();
    return () => {
      monitor.stop();
      if (monitorRef.current === monitor) monitorRef.current = null;
    };
  }, [jobId, generation, onJobUpdate, onTerminal]);

  const retryNow = useCallback(() => monitorRef.current?.retryNow(), []);
  const resumeMonitoring = useCallback(() => {
    setState(INITIAL_STATE);
    setGeneration((current) => current + 1);
  }, []);
  return { ...state, retryNow, resumeMonitoring };
}
