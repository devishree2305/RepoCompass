import { useEffect, useRef, useState } from "react";
import type { SearchFilters, SearchMode } from "../lib/client/repository-search";
import {
  createRepositorySearchController, initialRepositorySearchState, type SearchScope,
} from "../lib/client/repository-search-controller";

export function useRepositorySearch({ repositoryId, snapshotId, analysisRunId }: SearchScope) {
  const instance = useRef<ReturnType<typeof createRepositorySearchController> | null>(null);
  const [state, setState] = useState(initialRepositorySearchState);

  useEffect(() => {
    const controller = createRepositorySearchController({
      initialScope: { repositoryId, snapshotId: null, analysisRunId: null }, onChange: setState,
    });
    instance.current = controller;
    return () => {
      instance.current = null;
      controller.dispose();
    };
  }, [repositoryId]);

  useEffect(() => {
    instance.current?.setScope({ repositoryId, snapshotId, analysisRunId });
  }, [repositoryId, snapshotId, analysisRunId]);

  return {
    state,
    setQuery: (value: string) => instance.current?.setQuery(value),
    setMode: (mode: SearchMode) => instance.current?.setMode(mode),
    setFilters: (filters: SearchFilters) =>
      instance.current?.setFilters(filters),
    submit: () => instance.current?.submit(),
    clear: () => instance.current?.clear(),
    loadMore: () => instance.current?.loadMore(),
    retry: () => instance.current?.retry(),
  };
}
