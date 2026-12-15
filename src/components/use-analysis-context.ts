import { useEffect, useMemo, useRef, useState } from "react";
import { createAnalysisContext, emptyAnalysisContext, type AnalysisContextState } from "../lib/client/analysis-context";

export function useAnalysisContext(repositoryId: string, snapshotId: string | null) {
  const scope = useMemo(() => ({ repositoryId, snapshotId }), [repositoryId, snapshotId]);
  const [entry, setEntry] = useState<{ scope: typeof scope; state: AnalysisContextState } | null>(null);
  const active = useRef<{ scope: typeof scope; controller: ReturnType<typeof createAnalysisContext> } | null>(null);

  useEffect(() => {
    if (!scope.snapshotId) return;
    const controller = createAnalysisContext(scope.repositoryId, scope.snapshotId, (state) => setEntry({ scope, state }));
    active.current = { scope, controller };
    controller.retryStatus();
    return () => {
      active.current = null;
      controller.dispose();
    };
  }, [scope]);

  return {
    ...(entry?.scope === scope ? entry.state : emptyAnalysisContext),
    selectRun(runId: string) {
      if (active.current?.scope === scope) active.current.controller.selectRun(runId);
    },
    retryStatus() {
      if (active.current?.scope === scope) active.current.controller.retryStatus();
    },
  };
}
