"use client";

import {
  Background, BackgroundVariant, BaseEdge, Controls, Handle, MarkerType, MiniMap,
  Panel, Position, ReactFlow, ReactFlowProvider, getBezierPath, useEdgesState, useNodesState,
  useReactFlow,
  type Edge, type EdgeProps, type Node, type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DependencyGraph } from "../lib/client/analysis-explorer";
import { filterGraphLayout } from "../lib/client/analysis-graph-layout";
import { layoutDependencyGraph, layoutFocusedDependencies, type PositionedGraphEdge } from "../lib/client/analysis-graph-layout";

type FileNodeData = {
  path: string; outcome: string; directory: string; incoming: number; outgoing: number; cycle: boolean;
  onSelect(id: string): void;
};
type DependencyNode = Node<FileNodeData, "repositoryFile">;
type DependencyEdgeData = {
  sourcePath: string; targetPath: string; referenceCount: number; typeOnly: number; runtime: number;
  evidenceCount: number; cycle: boolean; classification: "type" | "runtime" | "mixed" | "neutral";
};
type DependencyFlowEdge = Edge<DependencyEdgeData, "dependency">;

const nodeTypes = { repositoryFile: RepositoryFileNode };
const edgeTypes = { dependency: DependencyEdge };

export function DependencyGraphCanvas({ graph, selectedFileId, onSelectFile, onOpenFile }: {
  graph: DependencyGraph; selectedFileId: string | null; onSelectFile(id: string): void; onOpenFile(id: string, path: string): void;
}) {
  const [query, setQuery] = useState("");
  const [hideTests, setHideTests] = useState(false);
  const [view, setView] = useState<"full" | "focused">("full");
  const fullLayout = useMemo(() => layoutDependencyGraph(graph), [graph]);
  const sourceLayout = useMemo(() => view === "focused" ? layoutFocusedDependencies(fullLayout, selectedFileId) : fullLayout, [view, fullLayout, selectedFileId]);
  const filtered = useMemo(() => filterGraphLayout(sourceLayout, query, hideTests), [sourceLayout, query, hideTests]);
  const [nodes, setNodes, onNodesChange] = useNodesState<DependencyNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<DependencyFlowEdge>([]);
  const [expanded, setExpanded] = useState(false);
  const layoutKey = view === "focused" ? `focused:${selectedFileId ?? "none"}` : "full";
  const previousLayoutKey = useRef(layoutKey);
  const sourceNode = fullLayout.nodes.find((node) => node.id === selectedFileId) ?? null;
  useEffect(() => {
    const incoming = new Map<string, number>(); const outgoing = new Map<string, number>();
    for (const edge of filtered.edges) {
      outgoing.set(edge.sourceFileId, (outgoing.get(edge.sourceFileId) ?? 0) + edge.referenceCount);
      incoming.set(edge.targetFileId, (incoming.get(edge.targetFileId) ?? 0) + edge.referenceCount);
    }
    const preservePositions = previousLayoutKey.current === layoutKey;
    previousLayoutKey.current = layoutKey;
    setNodes((current) => {
      const priorPositions = preservePositions ? new Map(current.map((node) => [node.id, node.position])) : new Map();
      return filtered.nodes.map((node) => ({
      id: node.id, type: "repositoryFile", position: priorPositions.get(node.id) ?? { x: node.x - 122, y: node.y - 41 },
      selected: node.id === selectedFileId,
      data: { path: node.path, outcome: node.outcome, directory: node.group, incoming: incoming.get(node.id) ?? 0, outgoing: outgoing.get(node.id) ?? 0, cycle: sourceLayout.cyclePaths.has(node.path), onSelect: onSelectFile, },
    }));
    });
    setEdges(filtered.edges.map((edge, index) => {
      const classification = edge.typeOnlyReferenceCount > 0 && edge.potentiallyRuntimeReferenceCount > 0 ? "mixed" : edge.typeOnlyReferenceCount > 0 ? "type" : edge.potentiallyRuntimeReferenceCount > 0 ? "runtime" : "neutral";
      const direction = edge.sourceFileId === selectedFileId ? "outgoing" : edge.targetFileId === selectedFileId ? "incoming" : "quiet";
      const color = edge.cycle ? "#e17d87" : direction === "outgoing" ? "#64c7a0" : direction === "incoming" ? "#e8b45e" : classification === "type" ? "#8aabf8" : classification === "mixed" ? "#b69ae8" : "#7190aa";
      return {
        id: `${edge.sourceFileId}:${edge.targetFileId}:${index}`, source: edge.sourceFileId, target: edge.targetFileId,
        type: "dependency", markerEnd: { type: MarkerType.ArrowClosed, color },
        style: { stroke: color, strokeWidth: direction === "quiet" ? 1.2 : 2.1, opacity: direction === "quiet" ? .24 : .92, strokeDasharray: classification === "type" ? "5 4" : edge.cycle ? "2 3" : undefined },
        data: { sourcePath: edge.sourcePath, targetPath: edge.targetPath, referenceCount: edge.referenceCount, typeOnly: edge.typeOnlyReferenceCount, runtime: edge.potentiallyRuntimeReferenceCount, evidenceCount: edge.evidence.length, cycle: edge.cycle, classification },
      };
    }));
  }, [filtered, selectedFileId, sourceLayout.cyclePaths, onSelectFile, setNodes, setEdges, layoutKey]);

  const selectNode = useCallback((id: string) => { onSelectFile(id); }, [onSelectFile]);
  const incomingEdges = filtered.edges.filter((edge) => edge.targetFileId === selectedFileId);
  const outgoingEdges = filtered.edges.filter((edge) => edge.sourceFileId === selectedFileId);

  return <section className="dependency-graph-explorer" aria-label="Dependency graph explorer">
    <div className="graph-command-bar">
      <label className="graph-search">Search files<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter by file path" /></label>
      <label className="graph-toggle"><input type="checkbox" checked={hideTests} onChange={(event) => setHideTests(event.target.checked)} /> Hide test files</label>
      <div className="graph-view-switch" role="group" aria-label="Dependency graph scope">
        <button type="button" aria-pressed={view === "full"} onClick={() => setView("full")}>Repository overview</button>
        <button type="button" aria-pressed={view === "focused"} disabled={!sourceNode} onClick={() => setView("focused")}>File neighborhood</button>
      </div>
      <span className="graph-result-count">{filtered.nodes.length} / {sourceLayout.nodes.length} files · {filtered.edges.length} / {sourceLayout.edges.length} connections</span>
    </div>
    {view === "focused" && <p className="graph-context-note" role="status">Direct dependencies around <strong>{sourceNode?.path ?? "the selected file"}</strong>. The repository overview still contains all returned graph data.</p>}
    {(filtered.hiddenNodes || filtered.hiddenEdges) ? <p className="graph-filter-notice" role="status">Current filters hide {filtered.hiddenNodes} files and {filtered.hiddenEdges} connections. Analysis coverage and server response truncation are unchanged.</p> : null}
    {graph.graph.truncation.truncated && <p className="graph-filter-notice" role="status">Server response is bounded: {graph.graph.truncation.nodesOmitted} files and {graph.graph.truncation.edgesOmitted} connections were omitted.</p>}
    {!graph.coverage || (typeof graph.coverage === "object" && "complete" in graph.coverage && graph.coverage.complete === false) ? <p className="graph-coverage-note" role="status">Analysis coverage is partial. The displayed graph may not include every repository dependency.</p> : null}

    <div className={`graph-canvas-and-details ${expanded ? "is-expanded" : ""}`}>
      <div className="graph-canvas-frame">
        {!filtered.nodes.length ? <div className="graph-empty-state" role="status"><strong>No files in this view</strong><span>Choose a file, switch to the repository overview, or adjust the filters.</span></div> : <ReactFlowProvider>
          <GraphFlowCanvas nodes={nodes} edges={edges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onSelect={selectNode} onCloseExpanded={() => setExpanded(false)} onExpand={() => setExpanded(true)} expanded={expanded} />
        </ReactFlowProvider>}
      </div>
      <aside className="graph-context-panel" aria-label="Selected file and dependency details">
        {sourceNode ? <>
          <p className="eyebrow">Selected file</p><h3 title={sourceNode.path}>{fileName(sourceNode.path)}</h3>
          <p className="graph-context-path">{sourceNode.path}</p>
          <div className="graph-file-badges"><span>{sourceNode.outcome}</span>{sourceLayout.cyclePaths.has(sourceNode.path) && <span className="cycle-badge">Cycle member</span>}<span>{sourceNode.group}</span></div>
          <div className="graph-degree-stats"><span><strong>{incomingEdges.length}</strong> incoming</span><span><strong>{outgoingEdges.length}</strong> outgoing</span></div>
          <button className="button button-secondary graph-open-source" type="button" onClick={() => onOpenFile(sourceNode.id, sourceNode.path)}>Open source file</button>
          <details className="graph-context-details" open><summary>Incoming dependencies</summary><EdgePathList edges={incomingEdges} direction="incoming" onSelect={selectNode} /></details>
          <details className="graph-context-details" open><summary>Outgoing dependencies</summary><EdgePathList edges={outgoingEdges} direction="outgoing" onSelect={selectNode} /></details>
        </> : <div className="graph-empty-selection"><strong>Select a file</strong><span>Choose a file node or a path in the file navigator to inspect its dependencies.</span></div>}
        <details className="graph-accessible-details"><summary>Accessible file list ({filtered.nodes.length})</summary><ul className="graph-accessible-list">{filtered.nodes.map((node) => <li key={node.id}><button type="button" aria-current={node.id === selectedFileId ? "true" : undefined} onClick={() => onSelectFile(node.id)} title={node.path}>{node.path}</button></li>)}</ul></details>
        <details className="graph-accessible-details"><summary>Accessible dependency list ({filtered.edges.length})</summary><ul className="graph-accessible-list">{filtered.edges.map((edge, index) => <li key={`${edge.sourceFileId}:${edge.targetFileId}:${index}`}><button type="button" onClick={() => onSelectFile(edge.sourceFileId)} title={`${edge.sourcePath} → ${edge.targetPath}`}>{edge.sourcePath} → {edge.targetPath} · {edge.referenceCount} refs{edge.cycle ? " · cycle" : ""}</button></li>)}</ul></details>
      </aside>
    </div>
    <div className="graph-key" aria-label="Graph legend">
      <span><i className="graph-key-file" /> File</span><span><i className="graph-key-file selected" /> Selected</span><span><i className="graph-key-line incoming" /> Incoming</span><span><i className="graph-key-line outgoing" /> Outgoing</span><span><i className="graph-key-line type" /> Type-only</span><span><i className="graph-key-line runtime" /> Potentially runtime</span><span><i className="graph-key-line mixed" /> Mixed</span><span><i className="graph-key-line cycle" /> Cycle</span>
    </div>
    <p className="graph-accessibility-hint">Use the canvas controls to pan and zoom, or use the accessible file and dependency lists to navigate without the graph.</p>
  </section>;
}

function GraphFlowCanvas({ nodes, edges, onNodesChange, onEdgesChange, onSelect, onCloseExpanded, onExpand, expanded }: {
  nodes: DependencyNode[]; edges: DependencyFlowEdge[]; onNodesChange: ReturnType<typeof useNodesState<DependencyNode>>[2];
  onEdgesChange: ReturnType<typeof useEdgesState<DependencyFlowEdge>>[2]; onSelect(id: string): void;
  onCloseExpanded(): void; onExpand(): void; expanded: boolean;
}) {
  const flow = useReactFlow<DependencyNode, DependencyFlowEdge>();
  const nodeIds = nodes.map((node) => node.id).join("|");
  useEffect(() => {
    if (!nodes.length) return;
    const frame = requestAnimationFrame(() => { void flow.fitView({ padding: .16, duration: 160 }); });
    return () => cancelAnimationFrame(frame);
  }, [flow, nodeIds, nodes.length]);
  return <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
    onNodeClick={(_, node) => onSelect(node.id)} fitView fitViewOptions={{ padding: .16, maxZoom: 1 }} minZoom={.12} maxZoom={2.4} nodesDraggable nodesConnectable={false} edgesFocusable
    aria-label="Repository dependency graph. Use arrow keys to move between nodes, plus and minus to zoom, and zero to fit the view." proOptions={{ hideAttribution: true }}>
    <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="#263548" />
    <Controls showInteractive={false} position="bottom-left" aria-label="Graph zoom controls" />
    <MiniMap pannable zoomable nodeColor={(node) => node.selected ? "#75a9ff" : node.data.cycle ? "#d97b84" : "#526b85"} maskColor="rgba(7, 12, 18, 0.72)" aria-label="Graph minimap" />
    <Panel position="top-right" className="graph-floating-controls">
      <button type="button" onClick={() => void flow.fitView({ padding: .16, duration: 180 })}>Fit</button>
      <button type="button" onClick={() => void flow.setViewport({ x: 0, y: 0, zoom: 1 }, { duration: 140 })}>Reset</button>
      {expanded ? <button type="button" onClick={onCloseExpanded}>Close expanded view</button> : <button type="button" onClick={onExpand}>Expand graph</button>}
    </Panel>
  </ReactFlow>;
}

function RepositoryFileNode({ id, data, selected }: NodeProps<DependencyNode>) {
  return <div className={`dependency-file-node ${selected ? "is-selected" : ""} ${data.cycle ? "is-cycle" : ""}`} title={data.path}>
    <Handle type="target" position={Position.Left} aria-label={`Incoming dependencies for ${data.path}`} />
    <button type="button" className="dependency-file-node-button" onClick={() => data.onSelect(id)} aria-label={`${data.path}; ${data.incoming} incoming and ${data.outgoing} outgoing references${data.cycle ? "; cycle member" : ""}`}>
      <span className={`dependency-file-icon ${fileKind(data.path)}`} aria-hidden="true">{fileIcon(data.path)}</span>
      <span className="dependency-file-copy"><strong>{fileName(data.path)}</strong><small>{data.directory === "." ? "Repository root" : data.directory}</small></span>
      {data.cycle && <span className="dependency-cycle-mark" aria-label="Cycle member">↻</span>}
      <span className="dependency-file-degree" aria-label={`${data.incoming} incoming and ${data.outgoing} outgoing references`}>↓{data.incoming} · ↑{data.outgoing}</span>
    </button>
    <Handle type="source" position={Position.Right} aria-label={`Outgoing dependencies from ${data.path}`} />
  </div>;
}

function DependencyEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, style }: EdgeProps<DependencyFlowEdge>) {
  const [path] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: .24 });
  return <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />;
}

function EdgePathList({ edges, direction, onSelect }: { edges: PositionedGraphEdge[]; direction: "incoming" | "outgoing"; onSelect(id: string): void }) {
  if (!edges.length) return <p className="graph-empty-selection">No {direction} file dependencies.</p>;
  return <ul className="graph-context-edge-list">{edges.map((edge, index) => {
    const target = direction === "incoming" ? { id: edge.sourceFileId, path: edge.sourcePath } : { id: edge.targetFileId, path: edge.targetPath };
    const type = edge.typeOnlyReferenceCount > 0 && edge.potentiallyRuntimeReferenceCount === 0 ? "type-only" : edge.typeOnlyReferenceCount > 0 ? "mixed" : "potentially runtime";
    return <li key={`${edge.sourceFileId}:${edge.targetFileId}:${index}`}><button type="button" onClick={() => onSelect(target.id)} title={target.path}><span>{direction === "incoming" ? "←" : "→"}</span>{target.path}</button><small>{edge.referenceCount} refs · {type}{edge.cycle ? " · cycle" : ""}</small></li>;
  })}</ul>;
}

function fileName(path: string): string { return path.slice(path.lastIndexOf("/") + 1) || path; }
function fileKind(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs"].includes(extension)) return "code";
  if (["json", "yaml", "yml", "toml", "ini", "env"].includes(extension)) return "config";
  if (["css", "scss", "less"].includes(extension)) return "style";
  if (["md", "mdx", "txt"].includes(extension)) return "document";
  return "file";
}
function fileIcon(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const kind = fileKind(path);
  if (kind === "code") return extension.startsWith("t") ? extension === "tsx" ? "TX" : "TS" : "JS";
  if (kind === "config") return "{}";
  if (kind === "style") return "#";
  if (kind === "document") return "MD";
  return "FILE";
}
