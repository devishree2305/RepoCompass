"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { ExplorerApiResult, FileContent, PinnedFile } from "../lib/client/file-explorer";
import { validateSearchQuery, type SearchMode, type SearchPage, type SourceSearchItem } from "../lib/client/repository-search";
import type { SearchScope } from "../lib/client/repository-search-controller";
import {
  fileName, paginationFocusTarget, requestMatchesScope, searchSelection, selectSearchResult, snippetMatch, verifiedEvidence,
  visibleSearchNavigation, type PaginationFocusAnchor, type SearchNavigation, type SearchPane, type SearchSelection,
} from "./repository-search-state";
import { SourceCodeViewer } from "./source-code-viewer";
import type { useAnalysisContext } from "./use-analysis-context";
import type { useRepositorySearch } from "./use-repository-search";

const modes = { path: "Path", symbol: "Symbol", source: "Source" } as const;
const guidance = {
  path: "Search file names and relative paths. ASCII letters match regardless of case.",
  symbol: "Search declaration names in the selected run. ASCII letters match regardless of case.",
  source: "Enter at least two Unicode code points. Source matches exact case and returns the first match per stored file.",
};
const languages = [
  "C", "C++", "CSS", "Go", "GraphQL", "HTML", "Java", "JavaScript", "PHP", "PowerShell", "Python", "Ruby",
  "Rust", "SCSS", "SQL", "Shell", "Svelte", "TypeScript", "Vue",
];

const initialNavigation: SearchNavigation = { pane: "results", selection: null };
type SearchReader = (pin: PinnedFile, signal: AbortSignal) => Promise<ExplorerApiResult<FileContent>>;
type Preview = { phase: "loading" } | { phase: "ready"; content: FileContent } | { phase: "error"; message: string };
type Search = ReturnType<typeof useRepositorySearch>;

export function RepositorySearch({ scope, search, analysis, readFile, active }: {
  scope: SearchScope;
  search: ReturnType<typeof useRepositorySearch>;
  analysis: ReturnType<typeof useAnalysisContext>;
  readFile: SearchReader;
  active: boolean;
}) {
  const [navigation, setNavigation] = useState(initialNavigation);
  const [preview, setPreview] = useState<{ selection: SearchSelection; attempt: number; result: Preview } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const request = search.state.submitted;
  const currentRequest = request && requestMatchesScope(request, scope) ? request : null;
  const visible = visibleSearchNavigation(navigation, currentRequest);
  const selection = visible.selection;

  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    void readFile(selection.pin, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setPreview({ selection, attempt, result: result.ok
        ? { phase: "ready", content: result.value }
        : { phase: "error", message: result.message } });
    });
    return () => controller.abort();
  }, [selection, attempt, readFile]);

  const displayed: Preview = preview && preview.selection === selection && preview.attempt === attempt
    ? preview.result : { phase: "loading" };
  const state = request && !currentRequest
    ? { ...search.state, page: null, pending: null, error: null, submitted: null, canRetry: false }
    : search.state;

  return <RepositorySearchView search={{ ...search, state }} analysis={analysis} navigation={visible}
    onPane={(pane) => setNavigation({ ...visible, pane })}
    onOpen={(index) => {
      if (!currentRequest || !state.page) return;
      const target = searchSelection(state.page, index, currentRequest);
      if (target) setNavigation(selectSearchResult(target));
    }}
    preview={displayed} onRetryFile={() => setAttempt((value) => value + 1)} active={active} />;
}

export function RepositorySearchView({ search, analysis, navigation, onPane, onOpen, preview, onRetryFile, active }: {
  search: Search;
  analysis: ReturnType<typeof useAnalysisContext>;
  navigation: SearchNavigation;
  onPane(pane: SearchPane): void;
  onOpen(index: number): void;
  preview: Preview;
  onRetryFile(): void;
  active: boolean;
}) {
  const id = useId();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const resultsTab = useRef<HTMLButtonElement>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const paginationFocus = useRef<(PaginationFocusAnchor & { button: HTMLButtonElement }) | null>(null);
  const sourcePanel = useRef<HTMLElement>(null);
  const savedScroll = useRef({ list: 0, page: 0 });
  const focusPane = useRef<SearchPane | null>(null);
  const { draft, page, pending, error, submitted, canRetry } = search.state;
  const { pane, selection } = navigation;
  const paginationUnavailable = pending !== null || canRetry;
  const symbolUnavailable = draft.mode === "symbol" && !analysis.run;
  const invalidQuery = error?.code === "invalid_request" && Boolean(validateSearchQuery(draft.mode, draft.query));

  useEffect(() => {
    if (!active || focusPane.current !== pane) return;
    focusPane.current = null;
    if (!window.matchMedia("(max-width: 760px)").matches) return;
    if (pane === "source") {
      sourcePanel.current?.focus({ preventScroll: true });
      sourcePanel.current?.scrollIntoView({ block: "nearest" });
    } else {
      if (list.current) list.current.scrollTop = savedScroll.current.list;
      window.scrollTo({ top: savedScroll.current.page, behavior: "instant" });
      const selected = list.current?.querySelector<HTMLButtonElement>('[aria-current="true"]');
      (selected ?? resultsTab.current)?.focus({ preventScroll: true });
    }
  }, [active, pane, selection]);

  useEffect(() => {
    function forgetIfMoved(event: Event) {
      const origin = paginationFocus.current?.button;
      if (!origin || event.target === origin) return;
      // Removing the final-page control can leave focus on the document.
      if (event.type === "focusin" && (event.target === document.body || event.target === document.documentElement)) return;
      paginationFocus.current = null;
    }
    function forgetOnWindowBlur() {
      paginationFocus.current = null;
    }

    document.addEventListener("focusin", forgetIfMoved);
    document.addEventListener("pointerdown", forgetIfMoved, true);
    window.addEventListener("blur", forgetOnWindowBlur);
    return () => {
      document.removeEventListener("focusin", forgetIfMoved);
      document.removeEventListener("pointerdown", forgetIfMoved, true);
      window.removeEventListener("blur", forgetOnWindowBlur);
    };
  }, []);

  useEffect(() => {
    const origin = paginationFocus.current;
    if (!origin) return;
    const focused = document.activeElement;
    const ownsFocus = focused === origin.button || focused === document.body || focused === document.documentElement;
    const target = paginationFocusTarget(origin, search.state, active, pane, ownsFocus);
    if (target === "wait") return;
    paginationFocus.current = null;
    if (target === "discard") return;

    const result = typeof target === "number" ? list.current?.querySelectorAll<HTMLButtonElement>(".search-result")[target] : null;
    (result ?? resultsHeading.current)?.focus();
  }, [active, pane, search.state]);

  function loadMore(button: HTMLButtonElement) {
    if (paginationUnavailable || !submitted || !page?.nextCursor) return;
    paginationFocus.current = document.activeElement === button ? { request: submitted, page, pane, button } : null;
    void search.loadMore();
  }

  function moveTo(target: SearchPane) {
    if (target === pane) return;
    paginationFocus.current = null;
    if (target === "source") savedScroll.current = { list: list.current?.scrollTop ?? 0, page: window.scrollY };
    focusPane.current = target;
    onPane(target);
  }

  function openResult(index: number) {
    paginationFocus.current = null;
    savedScroll.current = { list: list.current?.scrollTop ?? 0, page: window.scrollY };
    focusPane.current = "source";
    onOpen(index);
  }

  const filtersActive = Number(Boolean(draft.language)) + Number(Boolean(draft.directory));
  return <section className="search-workspace" aria-label="Repository search" data-pane={pane}>
    <div className="search-mobile-switch" role="group" aria-label="Search panels">
      <button ref={resultsTab} type="button" aria-pressed={pane === "results"} aria-controls={id + "-results"} onClick={() => moveTo("results")}>Results</button>
      <button type="button" aria-pressed={pane === "source"} aria-controls={id + "-source"} onClick={() => moveTo("source")}>Source</button>
    </div>
    <div className="search-results-panel" id={id + "-results"}>
      <form className="search-form" onSubmit={(event) => { event.preventDefault(); void search.submit(); }}>
        <fieldset className="search-modes">
          <legend>Search mode</legend>
          <div className="search-mode-options">
            {(Object.keys(modes) as SearchMode[]).map((mode) => <label key={mode}>
              <input type="radio" name={id + "-mode"} checked={draft.mode === mode} value={mode} onChange={() => search.setMode(mode)} />
              <span>{modes[mode]}</span>
            </label>)}
          </div>
        </fieldset>
        {draft.mode === "symbol" && <div className="search-analysis">
          {analysis.run ? <label className="search-field">Published analysis run
            <select value={analysis.run.id} onChange={(event) => analysis.selectRun(event.target.value)}>
              {analysis.status?.runs.filter((run) => run.status === "succeeded" || run.status === "partial").map((run) =>
                <option key={run.id} value={run.id}>{run.pipelineVersion} · {run.status} · {run.id.slice(0, 8)}</option>)}
            </select>
          </label> : <p className="search-note" role="status">Symbol search requires a published analysis run. Path and Source are available for this snapshot.</p>}
          {analysis.statusError && <p className="search-note" role="status">{analysis.statusError} <button type="button" className="text-button" onClick={analysis.retryStatus}>Retry analysis status</button></p>}
        </div>}
        <label className="search-field">{modes[draft.mode]} search
          <input type="search" value={draft.query} onChange={(event) => search.setQuery(event.target.value)}
            aria-describedby={id + "-guidance" + (invalidQuery ? " " + id + "-error" : "")} aria-invalid={invalidQuery || undefined} />
        </label>
        <p className="search-note" id={id + "-guidance"}>{guidance[draft.mode]}</p>
        <div className="search-filters" data-expanded={filtersOpen}>
          <button className="button button-secondary search-filter-toggle" type="button"
            aria-expanded={filtersOpen} aria-controls={id + "-filters"} onClick={() => setFiltersOpen(!filtersOpen)}>
            Filters{filtersActive ? " (" + filtersActive + " active)" : ""}
          </button>
          <div className="search-filter-fields" id={id + "-filters"}>
            <label className="search-field">Language
              <select value={draft.language ?? ""} onChange={(event) => search.setFilters({ language: event.target.value || null })}>
                <option value="">All languages</option>
                {languages.map((language) => <option key={language} value={language}>{language}</option>)}
              </select>
            </label>
            <label className="search-field">Directory
              <input value={draft.directory ?? ""} placeholder="All directories"
                onChange={(event) => search.setFilters({ directory: event.target.value || null })} />
            </label>
          </div>
        </div>
        <div className="search-actions">
          <button className="button button-primary" type="submit" disabled={pending === "initial" || symbolUnavailable}>Search</button>
          <button className="button button-secondary" type="button" onClick={search.clear}>Clear</button>
        </div>
      </form>
      <section className="search-results" aria-labelledby={id + "-heading"}>
        <h2 id={id + "-heading"} ref={resultsHeading} tabIndex={-1}>Results</h2>
        {page && <SearchCoverage page={page} />}
        {!page && !pending && !error && !symbolUnavailable && <p className="search-note">Submit a search to find matches in this snapshot.</p>}
        {pending && <p className="search-note" role="status">{pending === "initial" ? "Searching snapshot…" : "Loading more results…"}</p>}
        {error && <div className="search-error" role="alert" id={id + "-error"}>
          <span>{error.message}</span>
          {canRetry && (page || error.code !== "invalid_request") && <button className="text-button" type="button" onClick={() => void search.retry()}>
            {page ? "Retry loading more" : "Retry search"}
          </button>}
        </div>}
        {page && <p className={page.items.length ? "search-sr-only" : "search-note"} role="status">
          {page.items.length ? page.items.length + (page.items.length === 1 ? " result loaded." : " results loaded.") : "No matches for this search."}
        </p>}
        <div className="search-result-scroll" ref={list}>
          {page && submitted && page.items.length > 0 && <ResultRows page={page} query={submitted.query} selectedId={selection?.id} onOpen={openResult} />}
        </div>
        {page?.nextCursor && <button type="button" className="button button-secondary search-load-more"
          aria-disabled={paginationUnavailable || undefined} onClick={(event) => loadMore(event.currentTarget)}>Load more</button>}
      </section>
    </div>
    <section className="search-source-panel source-panel" id={id + "-source"} aria-label="Search source preview" tabIndex={-1} ref={sourcePanel}>
      <button className="button button-quiet search-back" type="button" onClick={() => moveTo("results")}>← Back to results</button>
      <SearchSource selection={selection} preview={preview} onRetry={onRetryFile} revealKey={active ? pane : "hidden"} />
    </section>
  </section>;
}

function SearchCoverage({ page }: { page: SearchPage }) {
  if (page.mode === "path") return <p className="search-coverage">Path search covers {page.coverage.indexedFiles} indexed files in this snapshot.</p>;
  if (page.mode === "source") return <p className="search-coverage">Stored text is available for {page.coverage.storedTextFiles} of {page.coverage.indexedFiles} indexed files. Source search covers those files.</p>;
  const coverage = page.coverage;
  return <div className="search-coverage">
    <p><strong>{coverage.complete ? "Complete analysis run" : "Partial analysis coverage"}</strong> · {coverage.analyzedFiles} of {coverage.totalFiles} files analyzed, {coverage.skippedFiles} skipped. Symbol search covers published declarations in this run. The snapshot has {coverage.indexedFiles} indexed files.</p>
    {(coverage.reasons.length > 0 || coverage.reasonsTruncated) && <details>
      <summary>Coverage details</summary>
      {coverage.reasons.length > 0 && <ul>{coverage.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>}
      {coverage.reasonsTruncated && <p>Some coverage reasons are omitted.</p>}
    </details>}
  </div>;
}

function ResultRows({ page, query, selectedId, onOpen }: {
  page: SearchPage; query: string; selectedId?: string; onOpen(index: number): void;
}) {
  return <ul className="search-result-list">{page.items.map((file, index) => {
    const symbol = page.mode === "symbol" ? page.items[index] : null;
    const source = page.mode === "source" ? page.items[index] : null;
    const id = symbol?.symbolId ?? file.fileId;
    return <li key={id}>
      <button type="button" className="search-result" aria-current={selectedId === id ? "true" : undefined} onClick={() => onOpen(index)}>
        <strong>{symbol?.name ?? (source ? file.path : fileName(file.path))}</strong>
        {!source && <span className="search-result-path">{file.path}</span>}
        {symbol ? <span>{symbol.kind} · line {symbol.range.start.line}, column {symbol.range.start.column}</span> :
          source ? <><span>Line {source.location.startLine}</span><SearchSnippet item={source} query={query} /></> :
            <span>{[file.fileType, file.language, file.extension, file.isEntryPoint && "Likely entry point"].filter(Boolean).join(" · ")}</span>}
      </button>
    </li>;
  })}</ul>;
}

function SearchSnippet({ item, query }: { item: SourceSearchItem; query: string }) {
  const text = item.snippet.text;
  const range = snippetMatch(item, query);
  return <code className="search-snippet">{range
    ? <>{text.slice(0, range.start)}<mark>{text.slice(range.start, range.end)}</mark>{text.slice(range.end)}</>
    : text}</code>;
}

function SearchSource({ selection, preview, onRetry, revealKey }: {
  selection: SearchSelection | null; preview: Preview; onRetry(): void; revealKey: string;
}) {
  if (!selection) return <div className="source-empty"><h2>Select a result</h2><p>Open a result to read its file in the pinned snapshot.</p></div>;
  const content = preview.phase === "ready" ? preview.content.file.content : null;
  const evidence = content === null ? null : verifiedEvidence(selection.range, content);
  const range = evidence && selection.request.mode === "source" &&
    content?.slice(evidence.start, evidence.end) !== selection.request.query ? null : evidence;
  return <>
    {content !== null && selection.range && !range &&
      <p role="status" className="search-evidence-notice">The returned evidence range is invalid for this file. Showing source without a highlight.</p>}
    <SourceCodeViewer key={selection.id} file={preview.phase === "ready" ? preview.content.file : selection.file}
      phase={preview.phase} content={content} error={preview.phase === "error" ? preview.message : null}
      onRetry={onRetry} highlightRange={range} revealKey={revealKey} />
  </>;
}
