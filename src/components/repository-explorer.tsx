"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createFileExplorerController,
  initialExplorerState,
  successfulSnapshotChoices,
  type DirectoryState,
  type ExplorerState,
  type FileNode,
  type PinnedFile,
  type FileTreeNode,
  type SnapshotSummary,
} from "../lib/client/file-explorer";
import {
  fetchIndexingHistoryPage,
  fetchRepository,
  mergeIndexingHistory,
  type ClientIndexingJob,
  type ClientRepository,
} from "../lib/client/repositories";
import { SourceCodeViewer } from "./source-code-viewer";
import { CopyCommitSha } from "./copy-commit-sha";
import { AnalysisWorkbench } from "./analysis-workbench";
import { useAnalysisContext } from "./use-analysis-context";
import { ExplainWorkspace } from "./explain-workspace";
import { RepositorySearch } from "./repository-search";
import { useRepositorySearch } from "./use-repository-search";
import { LogicExplorer } from "./logic-explorer";

const INITIAL_EXPLORER_STATE = initialExplorerState();

export function RepositoryExplorer({ repositoryId, initialSnapshotId = null }: { repositoryId: string; initialSnapshotId?: string | null }) {
  return <RepositoryExplorerSession key={`${repositoryId}:${initialSnapshotId ?? ""}`} repositoryId={repositoryId} initialSnapshotId={initialSnapshotId} />;
}

function RepositoryExplorerSession({ repositoryId, initialSnapshotId }: { repositoryId: string; initialSnapshotId: string | null }) {
  const [repository, setRepository] = useState<ClientRepository | null>(null);
  const [repositoryError, setRepositoryError] = useState("");
  const [explorer, setExplorer] = useState<ExplorerState>(INITIAL_EXPLORER_STATE);
  const [history, setHistory] = useState<ClientIndexingJob[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [snapshotChoice, setSnapshotChoice] = useState(initialSnapshotId ?? "latest");
  const [workspaceMode, setWorkspaceMode] = useState<"code" | "dependencies" | "search" | "explain" | "logic">("code");
  const [fileNavigationCollapsed, setFileNavigationCollapsed] = useState(false);
  const [graphSelectedFileId, setGraphSelectedFileId] = useState<string | null>(null);
  const [highlightRange, setHighlightRange] = useState<{ start: number; end: number } | null>(null);
  const controller = useRef<ReturnType<typeof createFileExplorerController> | null>(null);
  const historyController = useRef<AbortController | null>(null);
  const historyGeneration = useRef(0);
  const historyLoadingLock = useRef(false);
  const snapshotId = explorer.snapshot?.id ?? null;
  const analysis = useAnalysisContext(repositoryId, snapshotId);
  const searchScope = { repositoryId, snapshotId, analysisRunId: analysis.run?.id ?? null };
  const search = useRepositorySearch(searchScope);
  const readSearchFile = useCallback(async (pin: PinnedFile, signal: AbortSignal) => {
    const instance = controller.current;
    return instance ? instance.readPinnedFile(pin, signal) :
      { ok: false as const, code: "scope_unavailable", message: "The selected snapshot is unavailable." };
  }, []);

  async function loadHistory(cursor: string | null, suppliedController?: AbortController) {
    if (suppliedController?.signal.aborted) return;
    if (historyLoadingLock.current) return;
    historyLoadingLock.current = true;
    const generation = ++historyGeneration.current;
    const requestController = suppliedController ?? new AbortController();
    historyController.current = requestController;
    setHistoryLoading(true);
    setHistoryError("");
    const result = await fetchIndexingHistoryPage(repositoryId, cursor, requestController.signal);
    if (generation !== historyGeneration.current || requestController.signal.aborted) return;
    if (result.ok) {
      setHistory((current) => cursor ? mergeIndexingHistory(current, result.value.items) : result.value.items);
      setHistoryCursor(result.value.nextCursor);
      setHistoryError("");
    } else {
      setHistoryError(result.message);
    }
    historyLoadingLock.current = false;
    historyController.current = null;
    setHistoryLoading(false);
  }

  useEffect(() => {
    const detailsController = new AbortController();
    const jobsController = new AbortController();
    void fetchRepository(repositoryId, detailsController.signal).then((result) => {
      if (detailsController.signal.aborted) return;
      if (result.ok) setRepository(result.value);
      else setRepositoryError(result.message);
    });
    void Promise.resolve().then(() => loadHistory(null, jobsController));

    const instance = createFileExplorerController({
      repositoryId,
      initialSnapshotId,
      onChange: setExplorer,
    });
    controller.current = instance;
    instance.start();

    return () => {
      detailsController.abort();
      jobsController.abort();
      historyController.current?.abort();
      historyGeneration.current += 1;
      historyLoadingLock.current = false;
      instance.dispose();
      if (controller.current === instance) controller.current = null;
    };
    // The controller is intentionally scoped to a repository mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repositoryId, initialSnapshotId]);

  const currentSnapshotOptions = useMemo(() => {
    const choices = successfulSnapshotChoices(history);
    if (explorer.snapshot && !choices.some((item) => item.id === explorer.snapshot?.id)) {
      choices.unshift(explorer.snapshot);
    }
    return choices;
  }, [explorer.snapshot, history]);

  const retryExplorer = useCallback(() => controller.current?.retryRoot(), []);

  function switchSnapshot(value: string) {
    setSnapshotChoice(value);
    setGraphSelectedFileId(null);
    controller.current?.switchSnapshot(value === "latest" ? null : value);
  }

  if (repositoryError && !repository) {
    return <section className="state-panel state-error" role="alert">
      <h1>Repository unavailable</h1><p>{repositoryError}</p>
      <Link className="text-link" href={`/repositories/${encodeURIComponent(repositoryId)}`}>Back to repository</Link>
    </section>;
  }

  const identity = repository?.canonicalFullName ?? "Repository explorer";
  return (
    <section className="explorer-page" aria-label={`Code explorer for ${identity}`}>
      <div className="explorer-heading">
        <div className="explorer-heading-copy">
          <Link className="text-link" href={`/repositories/${encodeURIComponent(repositoryId)}`}>← Repository dashboard</Link>
          <p className="eyebrow">Explore codebase</p>
          <h1>{identity}</h1>
        </div>
        {currentSnapshotOptions.length > 0 && <label className="snapshot-picker">
          <span>Snapshot</span>
          <select value={snapshotChoice} onChange={(event) => switchSnapshot(event.target.value)} aria-label="Choose a successful snapshot">
            <option value="latest">Latest successful snapshot</option>
            {currentSnapshotOptions.map((snapshot) => <option key={snapshot.id} value={snapshot.id}>
              {snapshotLabel(snapshot)}
            </option>)}
          </select>
        </label>}
      </div>

      {explorer.snapshot && <div className="explorer-snapshot-banner" role="status">
        <span className="status-dot" aria-hidden="true" />
        <span>Exploring snapshot {explorer.snapshot.commitSha ? <CopyCommitSha sha={explorer.snapshot.commitSha} label="explorer snapshot commit" display={explorer.snapshot.commitSha.slice(0, 12)} /> : <code>commit unavailable</code>}</span>
        <span>{explorer.snapshot.fileCount.toLocaleString()} indexed {explorer.snapshot.fileCount === 1 ? "file" : "files"}</span>
        <time dateTime={explorer.snapshot.finishedAt}>{formatDate(explorer.snapshot.finishedAt)}</time>
      </div>}

      {explorer.phase === "ready" && <nav className="explorer-mode-switch" aria-label="Repository exploration modes">
        <button type="button" aria-current={workspaceMode === "code" ? "page" : undefined} onClick={() => setWorkspaceMode("code")}>Code explorer</button>
        <button type="button" aria-current={workspaceMode === "logic" ? "page" : undefined} onClick={() => setWorkspaceMode("logic")}>Logic explorer</button>
        <button type="button" aria-current={workspaceMode === "dependencies" ? "page" : undefined} onClick={() => { if (!graphSelectedFileId && explorer.selectedFile) setGraphSelectedFileId(explorer.selectedFile.fileId); setWorkspaceMode("dependencies"); }}>Dependency explorer</button>
        <button type="button" aria-current={workspaceMode === "search" ? "page" : undefined} onClick={() => setWorkspaceMode("search")}>Search</button>
        <button type="button" aria-current={workspaceMode === "explain" ? "page" : undefined} onClick={() => setWorkspaceMode("explain")}>Explain</button>
      </nav>}

      {explorer.phase === "loading" && <div className="state-panel explorer-loading" role="status"><span className="spinner" aria-hidden="true" /> Resolving successful snapshot…</div>}
      {explorer.phase === "error" && <div className="state-panel state-error" role="alert"><p>{explorer.error}</p><button type="button" className="button button-secondary" onClick={retryExplorer}>Retry snapshot</button></div>}
      {explorer.phase === "no_snapshot" && <div className="state-panel empty-state" role="status"><h2>No successful snapshot yet</h2><p>Repository files become available after an indexing attempt succeeds.</p></div>}

      {explorer.phase === "ready" && <>
      {workspaceMode === "logic" ? <div className="logic-explorer-layout">
        <FileTreePanel state={explorer} historyError={historyError} historyCursor={historyCursor} historyLoading={historyLoading} onLoadHistory={() => void loadHistory(historyCursor)} onSelect={(file) => { setHighlightRange(null); controller.current?.selectFile(file); }} onToggle={(path) => controller.current?.toggleDirectory(path)} onLoadMore={(path) => controller.current?.loadMore(path)} onRetry={(path) => controller.current?.retryDirectory(path)} />
        {explorer.selectedFile && snapshotId ? <LogicExplorer key={`${snapshotId}:${explorer.selectedFile.fileId}`} repositoryId={repositoryId} snapshotId={snapshotId} file={explorer.selectedFile} phase={explorer.content.phase} content={explorer.content.value?.file.fileId === explorer.selectedFile.fileId && explorer.content.value.snapshot.id === snapshotId ? explorer.content.value.file.content : null} error={explorer.content.message} onRetry={() => explorer.selectedFile && controller.current?.selectFile(explorer.selectedFile)} /> : <div className="source-empty"><h2>Select a source file</h2><p>Discover published functions and their control flow.</p></div>}
      </div> : workspaceMode === "code" ? <>
        <div className="explorer-workspace">
          <FileTreePanel state={explorer} historyError={historyError} historyCursor={historyCursor} historyLoading={historyLoading} onLoadHistory={() => void loadHistory(historyCursor)} onSelect={(file) => { setHighlightRange(null); setGraphSelectedFileId(file.fileId); controller.current?.selectFile(file); }} onToggle={(path) => controller.current?.toggleDirectory(path)} onLoadMore={(path) => controller.current?.loadMore(path)} onRetry={(path) => controller.current?.retryDirectory(path)} />
          <section className="source-panel" aria-label="Selected source file">
            {explorer.selectedFile ? <SourceCodeViewer file={explorer.selectedFile} phase={explorer.content.phase} content={explorer.content.value?.file.content ?? null} error={explorer.content.message} onRetry={() => explorer.selectedFile && controller.current?.selectFile(explorer.selectedFile)} highlightRange={highlightRange} /> : <div className="source-empty" role="status"><span className="source-empty-icon" aria-hidden="true">⌘</span><h2>Select a file</h2><p>Choose a file from the pinned snapshot to inspect its contents.</p></div>}
          </section>
        </div>
        <AnalysisWorkbench key={`${repositoryId}:${explorer.snapshot?.id ?? "none"}`} repositoryId={repositoryId} snapshotId={explorer.snapshot?.id ?? null} selectedFile={explorer.selectedFile} analysis={analysis}
          onOpenFile={(fileId, path) => { setHighlightRange(null); controller.current?.selectFileById(fileId, path); }}
          onOpenEvidence={(fileId, path, range) => { setHighlightRange(range); controller.current?.selectFileById(fileId, path); }} onHighlightSymbol={setHighlightRange} />
      </> : workspaceMode === "dependencies" ? <div className={`dependency-explorer-layout ${fileNavigationCollapsed ? "navigation-collapsed" : ""}`}>
        <FileTreePanel collapsed={fileNavigationCollapsed} onToggleCollapsed={() => setFileNavigationCollapsed((value) => !value)} graphMode state={explorer} historyError={historyError} historyCursor={historyCursor} historyLoading={historyLoading} onLoadHistory={() => void loadHistory(historyCursor)} onSelect={(file) => { setHighlightRange(null); setGraphSelectedFileId(file.fileId); controller.current?.selectFile(file); }} onToggle={(path) => controller.current?.toggleDirectory(path)} onLoadMore={(path) => controller.current?.loadMore(path)} onRetry={(path) => controller.current?.retryDirectory(path)} />
        <AnalysisWorkbench key={`${repositoryId}:${explorer.snapshot?.id ?? "none"}:graph`} graphOnly graphSelectedFileId={graphSelectedFileId} onSelectGraphFile={setGraphSelectedFileId} repositoryId={repositoryId} snapshotId={explorer.snapshot?.id ?? null} selectedFile={explorer.selectedFile} analysis={analysis}
          onOpenFile={(fileId, path) => { setHighlightRange(null); controller.current?.selectFileById(fileId, path); setWorkspaceMode("code"); }}
          onOpenEvidence={(fileId, path, range) => { setHighlightRange(range); controller.current?.selectFileById(fileId, path); setWorkspaceMode("code"); }} onHighlightSymbol={setHighlightRange} />
      </div> : null}
      <div hidden={workspaceMode !== "search"}>
        <RepositorySearch scope={searchScope} search={search} analysis={analysis} readFile={readSearchFile} active={workspaceMode === "search"} />
      </div>
      <div hidden={workspaceMode !== "explain"}>
        <ExplainWorkspace scope={searchScope} selectedFile={explorer.selectedFile} readFile={readSearchFile} active={workspaceMode === "explain"} commitSha={explorer.snapshot?.commitSha ?? null} />
      </div>
      </>}
    </section>
  );

}

function FileTreePanel({ state, historyError, historyCursor, historyLoading, onLoadHistory, onSelect, onToggle, onLoadMore, onRetry, graphMode = false, collapsed = false, onToggleCollapsed }: {
  state: ExplorerState; historyError: string; historyCursor: string | null; historyLoading: boolean; onLoadHistory(): void;
  onSelect(file: FileNode): void; onToggle(path: string): void; onLoadMore(path: string): void; onRetry(path: string): void;
  graphMode?: boolean; collapsed?: boolean; onToggleCollapsed?(): void;
}) {
  const root = state.directories[""];
  return <section className={`file-tree-panel ${graphMode ? "graph-file-navigation" : ""} ${collapsed ? "is-collapsed" : ""}`} aria-labelledby={graphMode ? "graph-file-tree-title" : "file-tree-title"}>
    <div className="explorer-panel-heading"><div><p className="eyebrow">Snapshot files</p>{!collapsed && <h2 id={graphMode ? "graph-file-tree-title" : "file-tree-title"}>File tree</h2>}</div>
      {graphMode && <button type="button" className="icon-button tree-collapse-button" aria-expanded={!collapsed} aria-label={collapsed ? "Expand file navigation" : "Collapse file navigation"} onClick={onToggleCollapsed}>{collapsed ? "›" : "‹"}</button>}
    </div>
    {!collapsed && <>
      {root?.children.length === 0 && !root.loading && !root.error && <p className="tree-empty" role="status">This successful snapshot contains no indexed files.</p>}
      {root?.error && <div className="inline-error" role="alert"><p>{root.error}</p><button className="text-button" type="button" onClick={() => onRetry("")}>Retry root files</button></div>}
      <ul className="file-tree" aria-label="Repository files">{root?.children.map((node) => <TreeItem key={`${node.type}:${node.path}`} node={node} state={state} onSelect={onSelect} onToggle={onToggle} onLoadMore={onLoadMore} onRetry={onRetry} />)}</ul>
      {root?.loading && <p className="tree-loading" role="status"><span className="spinner" aria-hidden="true" /> Loading files…</p>}
      {root?.nextCursor && !root.error && <button className="tree-load-more" type="button" disabled={root.loading} onClick={() => onLoadMore("")}>Load more files</button>}
      {historyError && <p className="field-help" role="status">Snapshot history could not be loaded. The latest successful snapshot is still available.</p>}
      {!historyError && historyCursor && <button className="tree-load-more" type="button" disabled={historyLoading} onClick={onLoadHistory}>{historyLoading ? "Loading snapshots…" : "Load older snapshots"}</button>}
    </>}
  </section>;
}

export function TreeItem({ node, state, onSelect, onToggle, onLoadMore, onRetry }: {
  node: FileTreeNode;
  state: ExplorerState;
  onSelect(file: FileNode): void;
  onToggle(path: string): void;
  onLoadMore(path: string): void;
  onRetry(path: string): void;
}) {
  if (node.type === "file") {
    const selected = state.selectedFile?.fileId === node.fileId;
    return <li className="tree-file-item">
      <button className={`tree-node tree-file ${selected ? "is-selected" : ""}`} type="button" aria-current={selected ? "true" : undefined} onClick={() => onSelect(node)}>
        <span className="tree-icon file-icon" aria-hidden="true"><FileGlyph /></span><span className="tree-node-name">{node.name}</span>
        {node.isEntryPoint && <span className="entry-point-indicator" title="Likely entry point" aria-label="Likely entry point">entry</span>}
      </button>
    </li>;
  }

  const directory = state.directories[node.path] ?? emptyDirectory();
  return <li className="tree-directory-item">
    <button className="tree-node tree-directory" type="button" aria-expanded={directory.expanded} onClick={() => onToggle(node.path)}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" && !directory.expanded) { event.preventDefault(); onToggle(node.path); }
        if (event.key === "ArrowLeft" && directory.expanded) { event.preventDefault(); onToggle(node.path); }
      }}>
      <span className={`tree-icon folder-icon ${directory.expanded ? "is-open" : ""}`} aria-hidden="true"><FolderGlyph /></span><span className="tree-node-name">{node.name}</span>
    </button>
    {directory.expanded && <>
      {directory.loading && <p className="tree-loading nested-loading" role="status"><span className="spinner" aria-hidden="true" /> Loading…</p>}
      {directory.error && <div className="inline-error nested-error" role="alert"><span>{directory.error}</span><button className="text-button" type="button" onClick={() => onRetry(node.path)}>Retry</button></div>}
      {directory.loaded && directory.children.length === 0 && !directory.error && <p className="tree-empty nested-empty" role="status">No indexed children.</p>}
      <ul className="file-tree nested-tree" aria-label={`${node.name} contents`}>
        {directory.children.map((child) => <TreeItem key={`${child.type}:${child.path}`} node={child} state={state}
          onSelect={onSelect} onToggle={onToggle} onLoadMore={onLoadMore} onRetry={onRetry} />)}
      </ul>
      {directory.nextCursor && !directory.error && <button className="tree-load-more nested-load-more" type="button" disabled={directory.loading} onClick={() => onLoadMore(node.path)}>Load more in {node.name}</button>}
    </>}
  </li>;
}

function FileGlyph() {
  return <svg viewBox="0 0 16 16" fill="none" focusable="false" aria-hidden="true"><path d="M3.5 1.75h5l4 4v8.5h-9z" /><path d="M8.5 1.75v4h4M5.5 9h5M5.5 11.5h5" /></svg>;
}

function FolderGlyph() {
  return <svg viewBox="0 0 18 16" fill="none" focusable="false" aria-hidden="true"><path d="M1.5 3.25h5l1.5 1.5h8.5v8.75h-15z" /><path d="m6.5 8 2.5 2.5L11.5 8" /></svg>;
}

function emptyDirectory(): DirectoryState {
  return { expanded: false, children: [], nextCursor: null, loaded: false, loading: false, error: null, retryCursor: null };
}

function snapshotLabel(snapshot: SnapshotSummary): string {
  const sha = snapshot.commitSha?.slice(0, 8) ?? snapshot.id.slice(0, 8);
  return `${sha} · ${formatDate(snapshot.finishedAt)}`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Date unavailable" : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}
