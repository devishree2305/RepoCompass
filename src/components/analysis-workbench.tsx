"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchAnalysisStatus, fetchDependencyGraph, fetchDependencyPage, fetchSymbolPage,
  formatAnalysisState, selectPublishedRun,
  type AnalysisStatus, type DependencyGraph, type DependencyReference, type AnalysisSymbol,
} from "../lib/client/analysis-explorer";
import type { FileNode } from "../lib/client/file-explorer";
import { startAnalysisMonitor } from "../lib/client/analysis-monitor";
import { dependencyTargetLabel, filterGraphLayout, layoutDependencyGraph, layoutFocusedDependencies } from "../lib/client/analysis-graph";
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
    {tab === "dependencies" && <section role="tabpanel" className="analysis-panel"><h3>File dependencies</h3>{!selectedFile ? <p>Select a file to inspect references.</p> : <><div className="direction-tabs"><button aria-pressed={direction === "outgoing"} onClick={() => setDirection("outgoing")}>Outgoing</button><button aria-pressed={direction === "incoming"} onClick={() => setDirection("incoming")}>Incoming</button></div>{dependencyError ? <p role="alert">{dependencyError} <button onClick={() => void loadDependencies()}>Retry</button></p> : dependenciesLoading ? <p role="status">Loading references…</p> : dependencies.length ? <ul className="analysis-list">{dependencies.map((item) => { const navigable = direction === "incoming" ? item.source : item.target; const typeOnly = item.typeOnly || (item.bindings.length > 0 && item.bindings.every((binding) => binding.typeOnly === true)); return <li key={item.id}><div><strong>{item.resolutionStatus}</strong> · {typeOnly ? "type-only" : "potential runtime"}<span>{dependencyTargetLabel({ resolutionStatus: item.resolutionStatus, specifier: item.specifier, targetPath: item.target?.path ?? null })} · {item.kind}{item.bindings.some((binding) => binding.typeOnly) ? " · includes type-only bindings" : ""}</span>{navigable && <button className="text-button" onClick={() => onOpenFile(navigable.fileId, navigable.path)}>Open {navigable.path}</button>}<details><summary>Reference evidence</summary><p>{item.source.path} · line {item.range.start.line}, column {item.range.start.column} · {item.resolutionReason ?? "No additional resolution note"}</p><button className="text-button" onClick={() => onOpenEvidence(item.source.fileId, item.source.path, { start: item.range.start.offset, end: item.range.end.offset })}>Open source evidence</button></details></div></li>;})}</ul> : <p>No references found in this direction.</p>}{dependencyCursor && <button className="button button-secondary" disabled={dependenciesLoading} onClick={() => void loadDependencies(dependencyCursor)}>Load more</button>}</>}</section>}
    {tab === "graph" && <section role="tabpanel" className="analysis-panel"><h3>File dependency graph</h3>{graphError && <p role="alert">{graphError} <button onClick={() => void loadGraph()}>Retry</button></p>}{graphLoading && <p role="status">Loading graph…</p>}{graph && <><p>{graph.graph.nodes.length} files · {graph.graph.edges.length} edges{graph.graph.truncation.truncated ? ` · response truncated (${graph.graph.truncation.nodesOmitted} nodes, ${graph.graph.truncation.edgesOmitted} edges omitted)` : ""}</p><p>{graph.graph.cycles.absenceIsMeaningful ? `${graph.graph.cycles.components.length} cycle groups` : "Cycle results are incomplete because analysis coverage is partial."}</p><DependencyGraphView graph={graph} selectedFileId={selectedFile?.fileId ?? null} onOpenFile={onOpenFile} /></>}</section>}
  </section>;
}

function DependencyGraphView({ graph, selectedFileId, onOpenFile }: { graph: DependencyGraph; selectedFileId: string | null; onOpenFile(id: string, path: string): void }) {
  const [query, setQuery] = useState("");
  const [excludeTests, setExcludeTests] = useState(false);
  const [view, setView] = useState<"full" | "focused">("full");
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const fullLayout = useMemo(() => layoutDependencyGraph(graph), [graph]);
  const sourceLayout = view === "focused" ? layoutFocusedDependencies(fullLayout, selectedFileId) : fullLayout;
  const filtered = useMemo(() => filterGraphLayout(sourceLayout, query, excludeTests), [sourceLayout, query, excludeTests]);
  const byId = useMemo(() => new Map(sourceLayout.nodes.map((node) => [node.id, node])), [sourceLayout.nodes]);
  const fitScale = Math.max(.4, Math.min(1.2, 1_000 / sourceLayout.width, 500 / sourceLayout.height));
  const selectedNode = sourceLayout.nodes.find((node) => node.id === selectedFileId);
  const selectionId = selectedNode?.id ?? null;
  const renderedIds = new Set(filtered.nodes.map((node) => node.id));
  const canShowAllLabels = view === "focused" || (scale >= 1.35 && filtered.nodes.length <= 32);
  const grouped = [...new Set(filtered.nodes.map((node) => node.group))];

  return <div className="graph-workspace">
    <div className="graph-toolbar">
      <label className="graph-search">Find file <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter by path" /></label>
      <label className="graph-filter"><input type="checkbox" checked={excludeTests} onChange={(event) => setExcludeTests(event.target.checked)} /> Hide test files</label>
      <div className="graph-view-tabs" role="group" aria-label="Graph view">
        <button aria-pressed={view === "full"} onClick={() => setView("full")}>Full graph</button>
        <button aria-pressed={view === "focused"} disabled={!selectedNode} onClick={() => setView("focused")}>Focused dependencies</button>
      </div>
    </div>
    {view === "focused" && <p className="graph-view-summary">Immediate dependencies of <strong>{selectedNode?.path ?? "the selected file"}</strong>: {filtered.nodes.length ? `${filtered.nodes.length - 1} neighboring files` : "no selected file in this graph"}. Full graph remains available.</p>}
    {(filtered.hiddenNodes > 0 || filtered.hiddenEdges > 0) && <p className="graph-filter-summary" role="status">Filters hide {filtered.hiddenNodes} nodes and {filtered.hiddenEdges} edges. This is a local view filter; server analysis coverage and response truncation are unchanged.</p>}
    <div className="graph-controls">
      <button onClick={() => setScale((value) => Math.min(2, value + .2))}>Zoom in</button>
      <button onClick={() => setScale((value) => Math.max(.25, value - .2))}>Zoom out</button>
      <button onClick={() => { setScale(fitScale); setPan({ x: 0, y: 0 }); }}>Fit view</button>
      <button onClick={() => { setScale(1); setPan({ x: 0, y: 0 }); }}>Reset</button>
      <span>Drag the graph to pan</span>
    </div>
    <div className="graph-legend" role="group" aria-label="Graph legend">
      <span><i className="legend-node selected" /> Selected file</span><span><i className="legend-node cycle" /> Cycle member</span>
      <span><i className="legend-edge incoming" /> Incoming</span><span><i className="legend-edge outgoing" /> Outgoing</span>
      <span><i className="legend-edge type-only" /> Type-only</span><span><i className="legend-edge runtime" /> Potentially runtime</span><span><i className="legend-edge mixed" /> Mixed references</span><span><i className="legend-edge cycle" /> Cycle edge</span>
    </div>
    <div className="dependency-graph-scroll" role="region" aria-label="Scrollable dependency graph">
      <svg viewBox={`0 0 ${sourceLayout.width} ${sourceLayout.height}`} width={sourceLayout.width} height={sourceLayout.height} role="group" aria-label={`${view === "full" ? "Full" : "Focused"} directed file dependency graph`} onPointerDown={(event) => { if (event.target instanceof Element && !event.target.closest(".graph-node")) { drag.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y }; event.currentTarget.setPointerCapture(event.pointerId); } }} onPointerMove={(event) => { if (drag.current) setPan({ x: drag.current.panX + event.clientX - drag.current.x, y: drag.current.panY + event.clientY - drag.current.y }); }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
        <g transform={`translate(${pan.x} ${pan.y}) scale(${scale})`}>
          <defs><marker id="analysis-graph-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="context-stroke" /></marker></defs>
          {grouped.map((group) => { const members = filtered.nodes.filter((node) => node.group === group); const first = members[0]; return first ? <text key={group} className="graph-group-label" x={first.x - 78} y={first.y - 18}>{group.length > 24 ? `${group.slice(0, 21)}…` : group}<title>{group}</title></text> : null; })}
          {filtered.edges.map((edge, index) => {
            const source = byId.get(edge.sourceFileId), target = byId.get(edge.targetFileId);
            if (!source || !target || !renderedIds.has(source.id) || !renderedIds.has(target.id)) return null;
            const direction = selectionId === edge.sourceFileId ? "outgoing" : selectionId === edge.targetFileId ? "incoming" : "";
            const kind = edge.typeOnlyReferenceCount > 0 && edge.potentiallyRuntimeReferenceCount > 0 ? "mixed" : edge.typeOnlyReferenceCount > 0 ? "type-only" : edge.potentiallyRuntimeReferenceCount > 0 ? "runtime" : "neutral";
            const d = source.id === target.id ? `M ${source.x + 8} ${source.y - 4} C ${source.x + 44} ${source.y - 42}, ${source.x + 44} ${source.y + 42}, ${source.x + 8} ${source.y + 4}` : `M ${source.x} ${source.y} L ${target.x} ${target.y}`;
            return <path key={`${edge.sourceFileId}:${edge.targetFileId}:${index}`} d={d} className={`graph-edge ${kind} ${direction} ${edge.cycle ? "cycle" : ""}`} markerEnd="url(#analysis-graph-arrow)" />;
          })}
          {filtered.nodes.map((node) => {
            const showLabel = canShowAllLabels || node.id === selectionId || node.id === hoveredId;
            return <g key={node.id} className={`graph-node ${node.id === selectionId ? "selected" : ""} ${sourceLayout.cyclePaths.has(node.path) ? "cycle" : ""}`} role="button" tabIndex={0} aria-label={`${node.path}, ${node.outcome}${sourceLayout.cyclePaths.has(node.path) ? ", cycle member" : ""}`} onMouseEnter={() => setHoveredId(node.id)} onMouseLeave={() => setHoveredId(null)} onFocus={() => setHoveredId(node.id)} onBlur={() => setHoveredId(null)} onClick={() => onOpenFile(node.id, node.path)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpenFile(node.id, node.path); } }}>
              <circle cx={node.x} cy={node.y} r={node.id === selectedFileId ? 9 : 6} />
              {showLabel && <text x={node.x + 11} y={node.y + 4}>{shortNodeLabel(node.path)}</text>}
              <title>{node.path}</title>
            </g>;
          })}
        </g>
      </svg>
    </div>
    {!filtered.nodes.length && <p role="status">No files match the current graph view and filters.</p>}
    <p className="graph-details-heading">Directories in view: {grouped.length} · {filtered.nodes.length} files · {filtered.edges.length} edges</p>
    <ul className="graph-accessible-list" aria-label="Files in graph">{filtered.nodes.map((node) => <li key={node.id}><button aria-current={node.id === selectionId ? "true" : undefined} onClick={() => onOpenFile(node.id, node.path)}>{node.path} · {node.outcome}{sourceLayout.cyclePaths.has(node.path) ? " · cycle member" : ""}</button></li>)}</ul>
    <details><summary>Dependency edges ({filtered.edges.length})</summary><ul className="graph-edge-list">{filtered.edges.map((edge, index) => <li key={`${edge.sourceFileId}:${edge.targetFileId}:${index}`}><strong>{edge.sourcePath} → {edge.targetPath}</strong>: {edge.referenceCount} refs, {edge.typeOnlyReferenceCount} type-only, {edge.potentiallyRuntimeReferenceCount} potentially runtime{edge.cycle ? " · cycle edge" : ""}{edge.evidence.map((evidence) => ` · ${evidence.kind}${evidence.typeOnly ? " type-only" : " runtime-capable"} offset ${evidence.startOffset}`).join("")} <button className="text-button" onClick={() => onOpenFile(edge.sourceFileId, edge.sourcePath)}>Open source file</button></li>)}</ul></details>
  </div>;
}

function shortNodeLabel(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.length > 20 ? `${name.slice(0, 17)}…` : name;
}
