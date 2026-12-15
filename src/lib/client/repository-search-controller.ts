import {
  fetchRepositorySearch, validateSearchQuery, type SearchFilters, type SearchMode, type SearchPage, type SearchRequest,
} from "./repository-search";
import type { ClientApiResult } from "./repositories";

export interface SearchScope {
  repositoryId: string;
  snapshotId: string | null;
  analysisRunId: string | null;
}

interface SearchDraft {
  query: string;
  mode: SearchMode;
  language: string | null;
  directory: string | null;
}

type SearchError = Extract<ClientApiResult<SearchPage>, { ok: false }>;

export interface RepositorySearchState {
  draft: SearchDraft;
  submitted: SearchRequest | null;
  page: SearchPage | null;
  pending: "initial" | "continuation" | null;
  error: SearchError | null;
  canRetry: boolean;
}

type SearchFetch = (input: SearchRequest, signal: AbortSignal) => Promise<ClientApiResult<SearchPage>>;

const defaultDraft: SearchDraft = { query: "", mode: "path", language: null, directory: null };

export function initialRepositorySearchState(): RepositorySearchState {
  return { draft: defaultDraft, submitted: null, page: null, pending: null, error: null, canRetry: false };
}

function mergeItems<T>(existing: T[], incoming: T[], key: (item: T) => string): T[] {
  const seen = new Set(existing.map(key));
  return [...existing, ...incoming.filter((item) => {
    const id = key(item);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  })];
}

function mergePage(previous: SearchPage | null, page: SearchPage): SearchPage {
  switch (page.mode) {
    case "symbol":
      return { ...page, items: mergeItems(previous?.mode === "symbol" ? previous.items : [], page.items, (item) => item.symbolId) };
    case "source":
      return { ...page, items: mergeItems(previous?.mode === "source" ? previous.items : [], page.items, (item) => item.fileId) };
    case "path":
      return { ...page, items: mergeItems(previous?.mode === "path" ? previous.items : [], page.items, (item) => item.fileId) };
  }
}

export function createRepositorySearchController({
  initialScope, onChange, search = fetchRepositorySearch,
}: { initialScope: SearchScope; onChange(state: RepositorySearchState): void; search?: SearchFetch }) {
  let scope = { ...initialScope };
  let state = initialRepositorySearchState();
  let active: AbortController | null = null;
  let failed: SearchRequest | null = null;
  let disposed = false;
  const usedCursors = new Set<string>();

  function update(change: Partial<RepositorySearchState>) {
    state = { ...state, ...change };
    onChange(state);
  }

  function abortActive() {
    const request = active;
    active = null;
    request?.abort();
  }

  function invalidate(draft = state.draft) {
    abortActive();
    failed = null;
    usedCursors.clear();
    update({ draft, submitted: null, page: null, pending: null, error: null, canRetry: false });
  }

  async function request(input: SearchRequest) {
    if (disposed || active) return;
    const controller = new AbortController();
    active = controller;
    failed = null;
    const cursor = input.cursor ?? null;
    update({ pending: cursor ? "continuation" : "initial", error: null, canRetry: false });

    let result: ClientApiResult<SearchPage>;
    try { result = await search(input, controller.signal); }
    catch { result = { ok: false, code: "network_error", message: "Search could not connect. Please retry." }; }
    // Even a transport that ignores abort cannot publish into a later submission.
    if (controller !== active) return;
    active = null;

    if (!result.ok) {
      if (result.code === "aborted") {
        update({ pending: null });
        return;
      }
      failed = input;
      update({ pending: null, error: result, canRetry: true });
      return;
    }

    if (cursor) usedCursors.add(cursor);
    const page = mergePage(cursor ? state.page : null, result.value);
    const repeated = page.nextCursor !== null && usedCursors.has(page.nextCursor);
    if (repeated) {
      update({
        pending: null, page: { ...page, nextCursor: null },
        error: { ok: false, code: "repeated_cursor", message: "Search pagination stopped because the server repeated a cursor." },
      });
    } else {
      update({ pending: null, page });
    }
  }

  return {
    getState: () => state,
    setScope(next: SearchScope) {
      if (disposed) return;
      const snapshotChanged = next.repositoryId !== scope.repositoryId || next.snapshotId !== scope.snapshotId;
      const symbolChanged = state.draft.mode === "symbol" && next.analysisRunId !== scope.analysisRunId;
      scope = { ...next };
      if (snapshotChanged) invalidate({ ...state.draft, directory: null });
      else if (symbolChanged) invalidate();
    },
    setQuery(query: string) {
      if (!disposed && query !== state.draft.query) invalidate({ ...state.draft, query });
    },
    setMode(mode: SearchMode) {
      if (!disposed && mode !== state.draft.mode) invalidate({ ...state.draft, mode });
    },
    setFilters(filters: SearchFilters) {
      if (disposed) return;
      const language = filters.language === undefined ? state.draft.language : filters.language;
      const directory = filters.directory === "/" ? null : filters.directory === undefined ? state.draft.directory : filters.directory;
      if (language !== state.draft.language || directory !== state.draft.directory) {
        invalidate({ ...state.draft, language, directory });
      }
    },
    submit() {
      if (disposed) return;
      invalidate();
      const { repositoryId, snapshotId, analysisRunId } = scope;
      const { mode, ...draft } = state.draft;
      const message = validateSearchQuery(mode, draft.query);
      if (message || !snapshotId) {
        update({ error: message
          ? { ok: false, code: "invalid_request", message }
          : { ok: false, code: "scope_unavailable", message: "Select a successful snapshot to search." },
        });
        return;
      }

      const base = { ...draft, repositoryId, snapshotId };
      let input: SearchRequest;
      if (mode === "symbol") {
        if (!analysisRunId) {
          update({ error: { ok: false, code: "scope_unavailable", message: "Select a published analysis run to search symbols." } });
          return;
        }
        input = { ...base, mode, analysisRunId };
      } else {
        input = { ...base, mode };
      }
      update({ submitted: input });
      return request(input);
    },
    loadMore() {
      if (disposed || active || failed || !state.submitted || !state.page?.nextCursor) return;
      return request({ ...state.submitted, cursor: state.page.nextCursor });
    },
    retry() {
      if (!disposed && failed) return request(failed);
    },
    cancel() {
      if (!active) return;
      abortActive();
      update({ pending: null });
    },
    clear() {
      if (!disposed) invalidate(defaultDraft);
    },
    dispose() {
      disposed = true;
      abortActive();
      failed = null;
    },
  };
}
