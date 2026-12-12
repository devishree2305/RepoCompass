"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchAnalysisStatus, fetchDependencyGraph, fetchDependencyPage, fetchSymbolPage,
  formatAnalysisState, selectPublishedRun,
  type AnalysisStatus, type DependencyGraph, type DependencyReference, type AnalysisSymbol,
} from "../lib/client/analysis-explorer";
import type { FileNode } from "../lib/client/file-explorer";
import { startAnalysisMonitor } from "../lib/client/analysis-monitor";
import { layoutDependencyGraph } from "../lib/client/analysis-graph";
import { isRepeatedAnalysisCursor, mergeUniqueById } from "../lib/client/analysis-pagination";

type Tab = "symbols" | "dependencies" | "graph";

export function AnalysisWorkbench({ repositoryId, snapshotId, selectedFile, onOpenFile, onOpenEvidence, onHighlightSymbol }: {
  repositoryId: string; snapshotId: string | null; selectedFile: FileNode | null;
  onOpenFile(fileId: string, path: string): void;
  onOpenEvidence(fileId: string, path: string, range: { start: number; end: number }): void;
  onHighlightSymbol(range: { start: number; end: number } | null): void;
}) {
  const [status, setStatus] = useState<AnalysisStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [tab, setTab] = useState<Tab>("symbols");
  const [runOverride, setRunOverride] = useState<string | null>(null);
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
  const [statusRetry, setStatusRetry] = useState(0);
  const symbolRequest = useRef<AbortController | null>(null);
  const dependencyRequest = useRef<AbortController | null>(null);
  const graphRequest = useRef<AbortController | null>(null);
  const symbolCursors = useRef(new Set<string>());
  const dependencyCursors = useRef(new Set<string>());

  useEffect(() => {
    if (!snapshotId) return;
    return startAnalysisMonitor({
      poll: (signal) => fetchAnalysisStatus(repositoryId, snapshotId, signal),
      onResult: (result) => { if (result.ok) { setStatus(result.value); setStatusError(""); } else if (result.code !== "aborted") setStatusError(result.message); },
      onTimeout: () => setStatusError("Monitoring paused after 10 minutes. The analysis may still be running."),
    });
  }, [repositoryId, snapshotId, statusRetry]);

  const run = useMemo(() => selectPublishedRun(status, runOverride), [status, runOverride]);
  // Reset UI data when the pinned analysis scope changes and abort its old requests.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { setSymbols([]); setSymbolsLoading(false); setSymbolCursor(null); setSymbolError(""); setDependencies([]); setDependenciesLoading(false); setDependencyCursor(null); setDependencyError(""); setGraph(null); setGraphLoading(false); setGraphError(""); symbolCursors.current.clear(); dependencyCursors.current.clear(); symbolRequest.current?.abort(); dependencyRequest.current?.abort(); graphRequest.current?.abort(); }, [snapshotId, run?.id, selectedFile?.fileId]);
  useEffect(() => { onHighlightSymbol(null); }, [snapshotId, run?.id, onHighlightSymbol]);
  useEffect(() => () => { symbolRequest.current?.abort(); dependencyRequest.current?.abort(); graphRequest.current?.abort(); }, []);

  const loadSymbols = useCallback(async (cursor: string | null = null) => {
    if (!snapshotId || !run || !selectedFile) return;
    if (cursor && symbolCursors.current.has(cursor)) { setSymbolCursor(null); setSymbolError("Symbol pagination stopped because the server repeated a cursor."); return; }
    if (cursor) symbolCursors.current.add(cursor);
    symbolRequest.current?.abort(); const ctrl = new AbortController(); symbolRequest.current = ctrl; setSymbolError(""); setSymbolsLoading(true);
    const result = await fetchSymbolPage({ repositoryId, snapshotId, analysisRunId: run.id, fileId: selectedFile.fileId, cursor, signal: ctrl.signal });
    if (ctrl.signal.aborted || symbolRequest.current !== ctrl) return;
    setSymbolsLoading(false);
    if (result.ok) {
      setSymbols((old) => cursor ? mergeUniqueById(old, result.value.items) : result.value.items);
      if (isRepeatedAnalysisCursor(symbolCursors.current, result.value.nextCursor)) { setSymbolCursor(null); setSymbolError("Symbol pagination stopped because the server repeated a cursor."); }
      else setSymbolCursor(result.value.nextCursor);
    }
    else if (result.code !== "aborted") { if (cursor) symbolCursors.current.delete(cursor); setSymbolError(result.message); }
  }, [repositoryId, snapshotId, run, selectedFile]);

  const loadDependencies = useCallback(async (cursor: string | null = null) => {
    if (!snapshotId || !run || !selectedFile) return;
    if (cursor && dependencyCursors.current.has(cursor)) { setDependencyCursor(null); setDependencyError("Dependency pagination stopped because the server repeated a cursor."); return; }
    if (cursor) dependencyCursors.current.add(cursor);
    dependencyRequest.current?.abort(); const ctrl = new AbortController(); dependencyRequest.current = ctrl; setDependencyError(""); setDependenciesLoading(true);
    const result = await fetchDependencyPage({ repositoryId, snapshotId, analysisRunId: run.id, fileId: selectedFile.fileId, direction, cursor, signal: ctrl.signal });
    if (ctrl.signal.aborted || dependencyRequest.current !== ctrl) return;
    setDependenciesLoading(false);
    if (result.ok) {
      setDependencies((old) => cursor ? mergeUniqueById(old, result.value.items) : result.value.items);
      if (isRepeatedAnalysisCursor(dependencyCursors.current, result.value.nextCursor)) { setDependencyCursor(null); setDependencyError("Dependency pagination stopped because the server repeated a cursor."); }
      else setDependencyCursor(result.value.nextCursor);
    }
    else { if (cursor) dependencyCursors.current.delete(cursor); setDependencyError(result.message); }
  }, [repositoryId, snapshotId, run, selectedFile, direction]);

  const loadGraph = useCallback(async () => {
    if (!snapshotId || !run) return;
    setGraphError("");
    graphRequest.current?.abort(); const ctrl = new AbortController(); graphRequest.current = ctrl; setGraphLoading(true);
    const result = await fetchDependencyGraph({ repositoryId, snapshotId, analysisRunId: run.id, signal: ctrl.signal });
    if (ctrl.signal.aborted || graphRequest.current !== ctrl) return;
    setGraphLoading(false);
    if (result.ok) setGraph(result.value); else setGraphError(result.message);
  }, [repositoryId, snapshotId, run]);

  // Fetch panel data in response to the active tab and pinned API scope.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (tab === "symbols" && selectedFile && run) void loadSymbols(); }, [tab, selectedFile, run, loadSymbols]);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (tab === "dependencies" && selectedFile && run) void loadDependencies(); }, [tab, direction, selectedFile, run, loadDependencies]);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (tab === "graph" && !graph && run) void loadGraph(); }, [tab, run, snapshotId, graph, loadGraph]);

  return <section className="analysis-workbench" aria-label="Static analysis explorer">
    <header className="analysis-overview"><div><p className="eyebrow">Static analysis</p><h2>{status ? formatAnalysisState(status.state) : statusError ? "Unavailable" : snapshotId ? "Loading analysis…" : "No snapshot selected"}</h2></div>
      {statusError && <button className="text-button" onClick={() => setStatusRetry((value) => value + 1)}>Retry status</button>}
      {run && <label>Analysis run <select value={run.id} onChange={(e) => setRunOverride(e.target.value)}>{status?.runs.filter((r) => r.status === "succeeded" || r.status === "partial").map((r) => <option key={r.id} value={r.id}>{r.pipelineVersion} · {r.status} · {r.id.slice(0, 8)}</option>)}</select></label>}
    </header>
    {statusError && <p role="status" className="field-help">{statusError}</p>}
    {status?.currentRun && (status.currentRun.status === "queued" || status.currentRun.status === "running") && <div className="analysis-active-progress"><p>Current attempt: {formatAnalysisState(status.currentRun.status)} · {status.currentRun.progressPercent === null ? `${status.currentRun.filesProcessed} files processed; total unknown` : `${status.currentRun.filesProcessed}/${status.currentRun.filesTotal} files · ${status.currentRun.progressPercent}%`}</p><progress aria-label="Current static analysis progress" max={100} value={status.currentRun.progressPercent ?? undefined} /></div>}
    {run && <><p className="field-help">Published analysis run · {run.status}</p><div className="analysis-metrics"><span>{run.filesProcessed}/{run.filesTotal} files processed</span><span>{run.filesAnalyzed} analyzed · {run.filesSkipped} skipped</span><span>{run.symbolsTotal} symbols</span><span>{run.referencesTotal} references</span></div></>}
    {run?.coverage && <details className="coverage-details"><summary>Coverage: {run.coverage.complete ? "complete" : "partial"}</summary>{run.coverage.reasons.length ? <ul>{run.coverage.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul> : <p>No coverage reasons reported.</p>}</details>}
    {status?.state === "failed" && status.currentRun?.failure && <p role="alert">{status.currentRun.failure.message}</p>}
    {!run && status && <p role="status">{status.state === "not_started" ? "Analysis has not started for this snapshot." : "No published analysis run is available yet."}</p>}
    <div className="analysis-tabs" role="tablist" aria-label="Analysis views">{(["symbols", "dependencies", "graph"] as const).map((name) => <button key={name} role="tab" aria-selected={tab === name} onClick={() => setTab(name)}>{name === "symbols" ? "Symbols" : name === "dependencies" ? "Dependencies" : "Dependency graph"}</button>)}</div>
    {tab === "symbols" && <section role="tabpanel" className="analysis-panel"><h3>Symbols {selectedFile ? `in ${selectedFile.path}` : ""}</h3>{!selectedFile ? <p>Select a file to inspect its symbols.</p> : symbolError ? <p role="alert">{symbolError} <button onClick={() => void loadSymbols()}>Retry</button></p> : symbolsLoading ? <p role="status">Loading symbols…</p> : symbols.length ? <ul className="analysis-list">{symbols.map((item) => <li key={item.id}><button onClick={() => { onHighlightSymbol({ start: item.range.start.offset, end: item.range.end.offset }); }}>{item.name}<span>{item.kind}{item.parent ? ` · ${item.parent.name}` : ""} · line {item.range.start.line}</span></button></li>)}</ul> : <p>No symbols found in this file.</p>}{symbolCursor && <button className="button button-secondary" disabled={symbolsLoading} onClick={() => void loadSymbols(symbolCursor)}>Load more symbols</button>}</section>}
    {tab === "dependencies" && <section role="tabpanel" className="analysis-panel"><h3>File dependencies</h3>{!selectedFile ? <p>Select a file to inspect references.</p> : <><div className="direction-tabs"><button aria-pressed={direction === "outgoing"} onClick={() => setDirection("outgoing")}>Outgoing</button><button aria-pressed={direction === "incoming"} onClick={() => setDirection("incoming")}>Incoming</button></div>{dependencyError ? <p role="alert">{dependencyError} <button onClick={() => void loadDependencies()}>Retry</button></p> : dependenciesLoading ? <p role="status">Loading references…</p> : dependencies.length ? <ul className="analysis-list">{dependencies.map((item) => { const navigable = direction === "incoming" ? item.source : item.target; const typeOnly = item.typeOnly || (item.bindings.length > 0 && item.bindings.every((binding) => binding.typeOnly === true)); return <li key={item.id}><div><strong>{item.resolutionStatus}</strong> · {typeOnly ? "type-only" : "potential runtime"}<span>{item.specifier ?? navigable?.path ?? "Unresolved reference"} · {item.kind}{item.bindings.some((binding) => binding.typeOnly) ? " · includes type-only bindings" : ""}</span>{navigable && <button className="text-button" onClick={() => onOpenFile(navigable.fileId, navigable.path)}>Open {navigable.path}</button>}<details><summary>Reference evidence</summary><p>{item.source.path} · line {item.range.start.line}, column {item.range.start.column} · {item.resolutionReason ?? "No additional resolution note"}</p><button className="text-button" onClick={() => onOpenEvidence(item.source.fileId, item.source.path, { start: item.range.start.offset, end: item.range.end.offset })}>Open source evidence</button></details></div></li>;})}</ul> : <p>No references found in this direction.</p>}{dependencyCursor && <button className="button button-secondary" disabled={dependenciesLoading} onClick={() => void loadDependencies(dependencyCursor)}>Load more</button>}</>}</section>}
    {tab === "graph" && <section role="tabpanel" className="analysis-panel"><h3>File dependency graph</h3>{graphError && <p role="alert">{graphError} <button onClick={() => void loadGraph()}>Retry</button></p>}{graphLoading && <p role="status">Loading graph…</p>}{graph && <><p>{graph.graph.nodes.length} files · {graph.graph.edges.length} edges{graph.graph.truncation.truncated ? ` · response truncated (${graph.graph.truncation.nodesOmitted} nodes, ${graph.graph.truncation.edgesOmitted} edges omitted)` : ""}</p><p>{graph.graph.cycles.absenceIsMeaningful ? `${graph.graph.cycles.components.length} cycle groups` : "Cycle results are incomplete because analysis coverage is partial."}</p><DependencyGraphView graph={graph} selectedFileId={selectedFile?.fileId ?? null} onOpenFile={onOpenFile} /></>}</section>}
  </section>;
}

function DependencyGraphView({ graph, selectedFileId, onOpenFile }: { graph: DependencyGraph; selectedFileId: string | null; onOpenFile(id: string, path: string): void }) {
  const [query, setQuery] = useState(""); const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 }); const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const width = 720; const height = 300;
  const layout = useMemo(() => layoutDependencyGraph(graph, width, height), [graph]);
  const { nodes, edges, cyclePaths: cycles } = layout;
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]); const filtered = query.toLowerCase();
  const visibleIds = new Set(nodes.filter((node) => !filtered || node.path.toLowerCase().includes(filtered)).map((node) => node.id));
  const fitScale = useMemo(() => {
    if (!nodes.length) return 1;
    const xs = nodes.map((node) => node.x), ys = nodes.map((node) => node.y);
    const graphWidth = Math.max(...xs) - Math.min(...xs) + 48, graphHeight = Math.max(...ys) - Math.min(...ys) + 32;
    return Math.min(2, width / graphWidth, height / graphHeight);
  }, [nodes, width, height]);
  return <><label className="graph-search">Find file <input value={query} onChange={(e) => setQuery(e.target.value)} /></label><div className="graph-controls"><button onClick={() => setScale((v) => Math.min(2, v + .2))}>Zoom in</button><button onClick={() => setScale((v) => Math.max(.5, v - .2))}>Zoom out</button><button onClick={() => { setScale(fitScale); setPan({ x: 0, y: 0 }); }}>Fit to view</button><button onClick={() => { setScale(1); setPan({ x: 0, y: 0 }); }}>Reset view</button><span>Drag graph to pan</span></div><div className="dependency-graph-scroll"><svg viewBox={`0 0 ${width} ${height}`} role="group" aria-label="Directed file dependency graph" onPointerDown={(e) => { if (e.target instanceof Element && !e.target.closest(".graph-node")) { drag.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y }; e.currentTarget.setPointerCapture(e.pointerId); } }} onPointerMove={(e) => { if (drag.current) setPan({ x: drag.current.panX + e.clientX - drag.current.x, y: drag.current.panY + e.clientY - drag.current.y }); }} onPointerUp={() => { drag.current = null; }}><g transform={`translate(${width / 2 + pan.x} ${height / 2 + pan.y}) scale(${scale}) translate(${-width / 2} ${-height / 2})`}>{edges.filter((edge) => visibleIds.has(edge.sourceFileId) && visibleIds.has(edge.targetFileId)).map((edge, i) => { const a = byId.get(edge.sourceFileId), b = byId.get(edge.targetFileId); const connection = selectedFileId === edge.sourceFileId ? "outgoing" : selectedFileId === edge.targetFileId ? "incoming" : ""; return a && b ? <line key={`${edge.sourceFileId}:${edge.targetFileId}:${i}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className={`graph-edge ${edge.potentiallyRuntimeReferenceCount ? "runtime" : "type-only"} ${connection}`} markerEnd="url(#graph-arrow)" /> : null; })}<defs><marker id="graph-arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 z" /></marker></defs>{nodes.filter((n) => visibleIds.has(n.id)).map((node) => <g key={node.id} className={`graph-node ${selectedFileId === node.id ? "selected" : ""} ${cycles.has(node.path) ? "cycle" : ""}`} role="button" tabIndex={0} onClick={() => onOpenFile(node.id, node.path)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpenFile(node.id, node.path); } }}><circle cx={node.x} cy={node.y} r="7" /><text x={node.x + 10} y={node.y + 4}>{node.path.split("/").pop()}</text><title>{node.path}</title></g>)}</g></svg></div><ul className="graph-accessible-list" aria-label="Graph files">{nodes.filter((n) => visibleIds.has(n.id)).map((node) => <li key={node.id}><button onClick={() => onOpenFile(node.id, node.path)}>{node.path} · {node.outcome}</button></li>)}</ul><details><summary>Dependency edges ({edges.length})</summary><ul>{edges.filter((edge) => visibleIds.has(edge.sourceFileId) && visibleIds.has(edge.targetFileId)).map((edge, i) => <li key={`${i}:${edge.sourceFileId}:${edge.targetFileId}`}>{edge.sourcePath} → {edge.targetPath}: {edge.referenceCount} refs, {edge.typeOnlyReferenceCount} type-only, {edge.potentiallyRuntimeReferenceCount} potentially runtime{edge.evidence.map((ev) => ` · ${ev.kind}${ev.typeOnly ? " type-only" : " runtime-capable"} source offset ${ev.startOffset} (line/column are not provided by the graph API)`).join("")} <button className="text-button" onClick={() => onOpenFile(edge.sourceFileId, edge.sourcePath)}>Open source file</button></li>)}</ul></details></>;
}
