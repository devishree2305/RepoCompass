"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchDependencyGraph, fetchDependencyPage, fetchSymbolPage,
  formatAnalysisState,
  type DependencyGraph, type DependencyReference, type AnalysisSymbol,
} from "../lib/client/analysis-explorer";
import type { FileNode } from "../lib/client/file-explorer";
import type { useAnalysisContext } from "./use-analysis-context";
import { dependencyTargetLabel } from "../lib/client/analysis-graph";
import { isRepeatedAnalysisCursor, mergeUniqueById } from "../lib/client/analysis-pagination";
import { emptyGraphRequestState, resetCursorHistory, shouldAutoLoadGraph } from "./analysis-workbench-state";

const DependencyGraphCanvas = dynamic(
  () => import("./dependency-graph-canvas").then((module) => module.DependencyGraphCanvas),
  { ssr: false, loading: () => <div className="graph-loading-placeholder" role="status">Loading interactive graph…</div> },
);

type Tab = "symbols" | "dependencies";

export function AnalysisWorkbench({ repositoryId, snapshotId, analysis, selectedFile, graphSelectedFileId, onSelectGraphFile, onOpenFile, onOpenEvidence, onHighlightSymbol, graphOnly = false }: {
  repositoryId: string; snapshotId: string | null; analysis: ReturnType<typeof useAnalysisContext>; selectedFile: FileNode | null; graphSelectedFileId?: string | null; onSelectGraphFile?(fileId: string): void; graphOnly?: boolean;
  onOpenFile(fileId: string, path: string): void;
  onOpenEvidence(fileId: string, path: string, range: { start: number; end: number }): void;
  onHighlightSymbol(range: { start: number; end: number } | null): void;
}) {
  const { status, statusError, run, selectRun, retryStatus } = analysis;
  const runId = run?.id;
  const [tab, setTab] = useState<Tab>("symbols");
  const [symbols, setSymbols] = useState<AnalysisSymbol[]>([]);
  const [symbolsLoading, setSymbolsLoading] = useState(false);
  const [symbolCursor, setSymbolCursor] = useState<string | null>(null);
  const [symbolError, setSymbolError] = useState("");
  const [dependencies, setDependencies] = useState<DependencyReference[]>([]);
  const [dependenciesLoading, setDependenciesLoading] = useState(false);
  const [direction, setDirection] = useState<"incoming" | "outgoing">("outgoing");
  const [dependencyCursor, setDependencyCursor] = useState<string | null>(null);
  const [dependencyError, setDependencyError] = useState("");
  const [graph, setGraph] = useState<DependencyGraph | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState("");
  const symbolRequest = useRef<AbortController | null>(null);
  const dependencyRequest = useRef<AbortController | null>(null);
  const graphRequest = useRef<AbortController | null>(null);
  const graphAttemptedScope = useRef<string | null>(null);
  const symbolCursors = useRef(new Set<string>());
  const dependencyCursors = useRef(new Set<string>());

  const graphScope = snapshotId && runId ? `${repositoryId}:${snapshotId}:${runId}` : null;
  // Clear only data whose API scope is no longer current.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSymbols([]); setSymbolsLoading(false); setSymbolCursor(null); setSymbolError("");
    setDependencies([]); setDependenciesLoading(false); setDependencyCursor(null); setDependencyError("");
    symbolCursors.current.clear(); dependencyCursors.current.clear();
    symbolRequest.current?.abort(); dependencyRequest.current?.abort();
  }, [repositoryId, snapshotId, runId, selectedFile?.fileId]);
  useEffect(() => {
    const reset = emptyGraphRequestState();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setGraph(reset.graph); setGraphLoading(reset.loading); setGraphError(reset.error); graphAttemptedScope.current = null; graphRequest.current?.abort();
  }, [graphScope]);
  useEffect(() => { onHighlightSymbol(null); }, [repositoryId, snapshotId, runId, onHighlightSymbol]);
  useEffect(() => () => { symbolRequest.current?.abort(); dependencyRequest.current?.abort(); graphRequest.current?.abort(); }, []);

  const loadSymbols = useCallback(async (cursor: string | null = null) => {
    if (!snapshotId || !runId || !selectedFile) return;
    if (cursor === null) resetCursorHistory(symbolCursors.current);
    if (cursor && symbolCursors.current.has(cursor)) { setSymbolCursor(null); setSymbolError("Symbol pagination stopped because the server repeated a cursor."); return; }
    if (cursor) symbolCursors.current.add(cursor);
    symbolRequest.current?.abort(); const ctrl = new AbortController(); symbolRequest.current = ctrl; setSymbolError(""); setSymbolsLoading(true);
    const result = await fetchSymbolPage({ repositoryId, snapshotId, analysisRunId: runId, fileId: selectedFile.fileId, cursor, signal: ctrl.signal });
    if (ctrl.signal.aborted || symbolRequest.current !== ctrl) return;
    setSymbolsLoading(false);
    if (result.ok) {
      setSymbols((old) => cursor ? mergeUniqueById(old, result.value.items) : result.value.items);
      if (isRepeatedAnalysisCursor(symbolCursors.current, result.value.nextCursor)) { setSymbolCursor(null); setSymbolError("Symbol pagination stopped because the server repeated a cursor."); }
      else setSymbolCursor(result.value.nextCursor);
    } else if (result.code !== "aborted") { if (cursor) symbolCursors.current.delete(cursor); setSymbolError(result.message); }
  }, [repositoryId, snapshotId, runId, selectedFile]);

  const loadDependencies = useCallback(async (cursor: string | null = null) => {
    if (!snapshotId || !runId || !selectedFile) return;
    if (cursor === null) resetCursorHistory(dependencyCursors.current);
    if (cursor && dependencyCursors.current.has(cursor)) { setDependencyCursor(null); setDependencyError("Dependency pagination stopped because the server repeated a cursor."); return; }
    if (cursor) dependencyCursors.current.add(cursor);
    dependencyRequest.current?.abort(); const ctrl = new AbortController(); dependencyRequest.current = ctrl; setDependencyError(""); setDependenciesLoading(true);
    const result = await fetchDependencyPage({ repositoryId, snapshotId, analysisRunId: runId, fileId: selectedFile.fileId, direction, cursor, signal: ctrl.signal });
    if (ctrl.signal.aborted || dependencyRequest.current !== ctrl) return;
    setDependenciesLoading(false);
    if (result.ok) {
      setDependencies((old) => cursor ? mergeUniqueById(old, result.value.items) : result.value.items);
      if (isRepeatedAnalysisCursor(dependencyCursors.current, result.value.nextCursor)) { setDependencyCursor(null); setDependencyError("Dependency pagination stopped because the server repeated a cursor."); }
      else setDependencyCursor(result.value.nextCursor);
    } else { if (cursor) dependencyCursors.current.delete(cursor); setDependencyError(result.message); }
  }, [repositoryId, snapshotId, runId, selectedFile, direction]);

  const loadGraph = useCallback(async () => {
    if (!snapshotId || !runId) return;
    const scope = `${repositoryId}:${snapshotId}:${runId}`;
    graphAttemptedScope.current = scope;
    setGraphError(""); graphRequest.current?.abort();
    const ctrl = new AbortController(); graphRequest.current = ctrl; setGraphLoading(true);
    const result = await fetchDependencyGraph({ repositoryId, snapshotId, analysisRunId: runId, signal: ctrl.signal });
    if (ctrl.signal.aborted || graphRequest.current !== ctrl) return;
    setGraphLoading(false);
    if (result.ok) setGraph(result.value); else setGraphError(result.message);
  }, [repositoryId, snapshotId, runId]);

  // Fetch only the active reader or graph workspace. Requests remain pinned to repository/snapshot/run/file.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (!graphOnly && tab === "symbols" && selectedFile && runId) void loadSymbols(); }, [graphOnly, tab, selectedFile, runId, loadSymbols]);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (!graphOnly && tab === "dependencies" && selectedFile && runId) void loadDependencies(); }, [graphOnly, tab, direction, selectedFile, runId, loadDependencies]);
  useEffect(() => {
    if (graphOnly && shouldAutoLoadGraph({ scope: graphScope, attemptedScope: graphAttemptedScope.current, hasGraph: graph !== null, loading: graphLoading, error: graphError })) void loadGraph();
  }, [graphOnly, graphScope, graph, graphLoading, graphError, loadGraph]);

  return <section className={`analysis-workbench ${graphOnly ? "analysis-workbench-graph" : ""}`} aria-label={graphOnly ? "Dependency explorer" : "Static analysis details"}>
    <header className="analysis-overview"><div><p className="eyebrow">{graphOnly ? "Repository dependency map" : "Static analysis"}</p><h2>{status ? formatAnalysisState(status.state) : statusError ? "Unavailable" : snapshotId ? "Loading analysis…" : "No snapshot selected"}</h2></div>
      {statusError && <button className="text-button" onClick={retryStatus}>Retry status</button>}
      {run && <label>Analysis run <select value={run.id} onChange={(event) => selectRun(event.target.value)}>{status?.runs.filter((item) => item.status === "succeeded" || item.status === "partial").map((item) => <option key={item.id} value={item.id}>{item.pipelineVersion} · {item.status} · {item.id.slice(0, 8)}</option>)}</select></label>}
    </header>
    {statusError && <p role="status" className="field-help">{statusError}</p>}
    {status?.currentRun && (status.currentRun.status === "queued" || status.currentRun.status === "running") && <div className="analysis-active-progress"><p>Current attempt: {formatAnalysisState(status.currentRun.status)} · {status.currentRun.progressPercent === null ? `${status.currentRun.filesProcessed} files processed; total unknown` : `${status.currentRun.filesProcessed}/${status.currentRun.filesTotal} files · ${status.currentRun.progressPercent}%`}</p><progress aria-label="Current static analysis progress" max={100} value={status.currentRun.progressPercent ?? undefined} /></div>}
    {run && <><div className="analysis-run-summary"><span>{run.filesProcessed}/{run.filesTotal} files processed</span><span>{run.filesAnalyzed} analyzed · {run.filesSkipped} skipped</span><span>{run.symbolsTotal} symbols</span><span>{run.referencesTotal} references</span><span>{run.pipelineVersion} · parser {run.parserVersion}</span></div>
      {run.coverage && <details className="coverage-details"><summary>Coverage: {run.coverage.complete ? "complete" : "partial"}</summary>{run.coverage.reasons.length ? <ul>{run.coverage.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul> : <p>No coverage reasons reported.</p>}</details>}</>}
    {status?.state === "failed" && status.currentRun?.failure && <p role="alert">{status.currentRun.failure.message}</p>}
    {!run && status && <p role="status">{status.state === "not_started" ? "Analysis has not started for this snapshot." : "No published analysis run is available yet."}</p>}
    {graphOnly ? <>
      {graphError && <p role="alert" className="graph-error">{graphError} <button className="text-button" type="button" onClick={() => { graphAttemptedScope.current = null; void loadGraph(); }}>Retry graph</button></p>}
      {graphLoading && !graph && <div className="graph-loading-placeholder" role="status">Loading dependency map…</div>}
      {graph && <DependencyGraphCanvas key={`${repositoryId}:${snapshotId}:${run?.id}`} graph={graph} selectedFileId={graphSelectedFileId === undefined ? selectedFile?.fileId ?? null : graphSelectedFileId} onSelectFile={onSelectGraphFile ?? (() => undefined)} onOpenFile={onOpenFile} />}
    </> : <>
      <div className="analysis-tabs" role="tablist" aria-label="Analysis details">{(["symbols", "dependencies"] as const).map((name) => <button key={name} type="button" role="tab" aria-selected={tab === name} onClick={() => setTab(name)}>{name === "symbols" ? "Symbols" : "Dependencies"}</button>)}</div>
      {tab === "symbols" && <section role="tabpanel" className="analysis-panel"><h3>Symbols {selectedFile ? `in ${selectedFile.path}` : ""}</h3>{!selectedFile ? <p>Select a file to inspect its symbols.</p> : symbolError ? <p role="alert">{symbolError} <button type="button" onClick={() => void loadSymbols()}>Retry</button></p> : symbolsLoading ? <p role="status">Loading symbols…</p> : symbols.length ? <ul className="analysis-list">{symbols.map((item) => <li key={item.id}><button type="button" onClick={() => onHighlightSymbol({ start: item.range.start.offset, end: item.range.end.offset })}>{item.name}<span>{item.kind}{item.parent ? ` · ${item.parent.name}` : ""} · line {item.range.start.line}</span></button></li>)}</ul> : <p>No symbols found in this file.</p>}{symbolCursor && <button className="button button-secondary" type="button" disabled={symbolsLoading} onClick={() => void loadSymbols(symbolCursor)}>Load more symbols</button>}</section>}
      {tab === "dependencies" && <section role="tabpanel" className="analysis-panel"><h3>File dependencies</h3>{!selectedFile ? <p>Select a file to inspect references.</p> : <><div className="direction-tabs"><button type="button" aria-pressed={direction === "outgoing"} onClick={() => setDirection("outgoing")}>Outgoing</button><button type="button" aria-pressed={direction === "incoming"} onClick={() => setDirection("incoming")}>Incoming</button></div>{dependencyError ? <p role="alert">{dependencyError} <button type="button" onClick={() => void loadDependencies()}>Retry</button></p> : dependenciesLoading ? <p role="status">Loading references…</p> : dependencies.length ? <ul className="analysis-list">{dependencies.map((item) => { const navigable = direction === "incoming" ? item.source : item.target; const typeOnly = item.typeOnly || (item.bindings.length > 0 && item.bindings.every((binding) => binding.typeOnly === true)); return <li key={item.id}><div><strong>{item.resolutionStatus}</strong> · {typeOnly ? "type-only" : "potential runtime"}<span>{dependencyTargetLabel({ resolutionStatus: item.resolutionStatus, specifier: item.specifier, targetPath: item.target?.path ?? null })} · {item.kind}</span>{navigable && <button type="button" className="text-button" onClick={() => onOpenFile(navigable.fileId, navigable.path)}>Open {navigable.path}</button>}<details><summary>Reference evidence</summary><p>{item.source.path} · line {item.range.start.line}, column {item.range.start.column} · {item.resolutionReason ?? "No additional resolution note"}</p><button type="button" className="text-button" onClick={() => onOpenEvidence(item.source.fileId, item.source.path, { start: item.range.start.offset, end: item.range.end.offset })}>Open source evidence</button></details></div></li>;})}</ul> : <p>No references found in this direction.</p>}{dependencyCursor && <button className="button button-secondary" type="button" disabled={dependenciesLoading} onClick={() => void loadDependencies(dependencyCursor)}>Load more</button>}</>}</section>}
    </>}
  </section>;
}
