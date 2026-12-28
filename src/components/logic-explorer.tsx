"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { layoutLogicGraph, matchesScope, readLogic, sourceSelection, supportsLogicFile, type Functions, type GraphResult, type LogicScope, type Run, type SpringResult, type Status } from "../lib/client/logic-explorer";
import type { LogicGraph, LogicRange } from "../lib/logic/contracts";
import type { FileNode } from "../lib/client/file-explorer";
import { SourceCodeViewer } from "./source-code-viewer";

type Load<T> = { value: T | null; error: string; key?: string };
function useRead<T>(scope: LogicScope, path: string, revision = 0, cursor?: string): Load<T> {
  const [state, setState] = useState<Load<T>>({ value: null, error: "" });
  const { repositoryId, snapshotId, runId, fileId } = scope;
  const key = JSON.stringify([repositoryId, snapshotId, runId, fileId, path, revision, cursor]);
  useEffect(() => {
    const controller = new AbortController();
    void readLogic<T>({ repositoryId, snapshotId, ...(runId ? { runId } : {}), ...(fileId ? { fileId } : {}) }, path, controller.signal, cursor).then(value => {
      if (!controller.signal.aborted) setState({ value, error: "", key });
    }).catch((error: unknown) => { if (!controller.signal.aborted) setState({ value: null, error: error instanceof Error ? error.message : "Logic unavailable.", key }); });
    return () => controller.abort();
  }, [repositoryId, snapshotId, runId, fileId, path, revision, cursor, key]);
  return state.key === key ? state : { value: null, error: "" };
}

type Props = { repositoryId: string; snapshotId: string; file: FileNode; phase: "idle" | "loading" | "ready" | "error"; content: string | null; error: string | null; onRetry(): void };
export function LogicExplorer(props: Props) {
  const [revision, setRevision] = useState(0);
  return <LogicSession key={`${props.repositoryId}:${props.snapshotId}:${props.file.fileId}:${revision}`} {...props} refresh={() => setRevision(n => n + 1)} />;
}

function LogicSession(props: Props & { refresh(): void }) {
  const scope = { repositoryId: props.repositoryId, snapshotId: props.snapshotId };
  const status = useRead<Status>(scope, "");
  const runs = status.value?.runs.filter(run => matchesScope(run, scope)) ?? [];
  const published = runs.filter(run => run.published && run.supported && ["succeeded", "partial"].includes(run.status));
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const run = published.find(item => item.id === selectedRun) ?? published[0];
  const latest = runs[0];
  return <section className="logic-workspace" aria-label="Logic explorer">
    <header className="logic-toolbar"><div><h2>Logic explorer</h2><p>Static control flow · {props.file.path}</p></div><button className="button button-secondary" onClick={props.refresh}>Refresh logic</button></header>
    {status.error ? <p role="alert" className="logic-message">{status.error}</p> : !status.value ? <p role="status" className="logic-message">Loading logic status…</p> : <>
      {latest && <p className="logic-message" role="status">Latest run: {latest.status} · {latest.filesProcessed}/{latest.filesTotal} files · {latest.functionsTotal} functions {latest.failureCode && `· ${latest.failureCode}`}</p>}
      {status.value.runsTruncated && <p>Run history is limited to recent runs.</p>}
      {run ? <><label className="logic-run-picker">Published run <select value={run.id} onChange={event => setSelectedRun(event.target.value)}>{published.map(item => <option key={item.id} value={item.id}>{item.status === "succeeded" ? "Complete" : "Partial"} · {item.id.slice(0, 8)}</option>)}</select></label>
        {run.coverageReasons.length > 0 && <p className="logic-message">Run coverage: {run.coverageReasons.join(", ")}</p>}
        {supportsLogicFile(props.file) ? <LogicFile key={run.id} {...props} run={run} /> : <><p role="status">Unsupported file type for logic analysis.</p><SourceCodeViewer file={props.file} phase={props.phase} content={props.content} error={props.error} onRetry={props.onRetry} /></>}
      </> : <p role="status" className="logic-message">{latest ? latest.supported ? `No published logic yet (${latest.status}).` : "Unsupported logic version." : "No logic runs for this snapshot."}</p>}
    </>}
  </section>;
}

function LogicFile(props: Props & { run: Run }) {
  const scope = { repositoryId: props.repositoryId, snapshotId: props.snapshotId, runId: props.run.id, fileId: props.file.fileId };
  const [cursor, setCursor] = useState<string | undefined>();
  const [previous, setPrevious] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [range, setRange] = useState<LogicRange | null>(null);
  const page = useRead<Functions>(scope, "/functions", 0, cursor);
  const items = page.value?.path === props.file.path ? page.value.items : [];
  const selectedKey = items.find(item => item.definition.id === selected)?.definition.id ?? items[0]?.definition.id;
  const [verifiedHash, setVerifiedHash] = useState<{ source: string; hash: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const source = props.content;
    if (source !== null && globalThis.crypto?.subtle) void crypto.subtle.digest("SHA-256", new TextEncoder().encode(source)).then(bytes => {
      if (!cancelled) setVerifiedHash({ source, hash: Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("") });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [props.content]);
  const sourceMatches = verifiedHash?.source === props.content && verifiedHash?.hash === page.value?.contentSha256;
  const highlight = sourceMatches ? sourceSelection(range, props.content) : null;
  return <div className="logic-detail-grid">
    <div className="logic-results"><h3>Functions</h3>
      {page.error ? <p role="alert">{page.error}</p> : !page.value ? <p role="status">Loading functions…</p> : <>
        <p className="logic-coverage">{page.value.coverage} {page.value.reasons.join(", ")}</p>
        {items.length === 0 && <p>No functions in this result.</p>}
        <div className="logic-function-list">{items.map(item => <button key={item.definition.id} aria-pressed={item.definition.id === selectedKey} onClick={() => { setSelected(item.definition.id); setRange(null); }}><strong>{item.definition.name ?? "Anonymous function"}</strong><small>Line {item.definition.declaration.start.line} · {item.coverage}</small></button>)}</div>
        <div className="logic-pages"><button disabled={!previous.length} onClick={() => { setCursor(previous.at(-1) || undefined); setPrevious(previous.slice(0, -1)); setSelected(null); setRange(null); }}>Previous</button><button disabled={!page.value.nextCursor} onClick={() => { setPrevious([...previous, cursor ?? ""]); setCursor(page.value!.nextCursor!); setSelected(null); setRange(null); }}>Next</button></div>
      </>}
      {selectedKey && <FunctionGraph key={selectedKey} scope={scope} functionKey={selectedKey} file={page.value!} onRange={setRange} />}
      {props.file.extension?.toLowerCase() === ".java" && page.value && <SpringPanel scope={scope} file={page.value} onRange={setRange} />}
    </div>
    <section className="source-panel" aria-label="Logic source evidence"><p className="logic-source-heading">{highlight && range ? `Selected source · line ${range.start.line}` : range ? "Exact source evidence unavailable for this selection." : "Select a graph node or evidence item"}</p><SourceCodeViewer file={props.file} phase={props.phase} content={props.content} error={props.error} onRetry={props.onRetry} highlightRange={highlight} /></section>
  </div>;
}

function FunctionGraph({ scope, functionKey, file, onRange }: { scope: LogicScope; functionKey: string; file: Functions; onRange(range: LogicRange | null): void }) {
  const result = useRead<GraphResult>(scope, `/functions/${encodeURIComponent(functionKey)}`);
  if (result.error) return <p role="alert">{result.error}</p>;
  if (!result.value) return <p role="status">Loading control flow…</p>;
  const fn = result.value.function;
  if (fn.definition.id !== functionKey || !matchesScope(fn.file, { repositoryId: scope.repositoryId, snapshotId: scope.snapshotId, fileId: scope.fileId }) || fn.file.logicRunId !== scope.runId || fn.file.relativePath !== file.path || fn.file.contentSha256 !== file.contentSha256) return <p role="alert">Function scope mismatch.</p>;
  return <section><h3>Control flow · {fn.coverage}</h3><p>{fn.reasons.join(", ")}</p><button className="logic-link" onClick={() => onRange(fn.definition.declaration)}>View declaration · line {fn.definition.declaration.start.line}</button>{fn.graph ? <LogicGraphCanvas graph={fn.graph} onRange={onRange} /> : <p role="status">No CFG for this function.</p>}</section>;
}

export function LogicGraphCanvas({ graph, onRange }: { graph: LogicGraph; onRange(range: LogicRange | null): void }) {
  const layout = useMemo(() => { try { return layoutLogicGraph(graph); } catch { return null; } }, [graph]);
  const marker = useId();
  const [zoom, setZoom] = useState(1);
  const [active, setActive] = useState<string | null>(null);
  if (!layout) return <p role="alert">Graph is unavailable within the rendering limits.</p>;
  return <div className="logic-graph"><div className="logic-graph-controls"><button onClick={() => setZoom(z => Math.max(.5, z - .25))} aria-label="Zoom out">−</button><button onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button><button onClick={() => setZoom(z => Math.min(2, z + .25))} aria-label="Zoom in">+</button></div>
    <div className="logic-graph-scroll" tabIndex={0} aria-label="Control flow graph, scroll to pan"><div style={{ width: layout.width * zoom, height: layout.height * zoom, position: "relative" }}><div className="logic-graph-plane" style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}>
      <svg width={layout.width} height={layout.height} aria-hidden="true"><defs><marker id={marker} markerWidth="9" markerHeight="9" refX="8" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8 Z" fill="#8499ac" /></marker></defs>{layout.edges.map(edge => <g key={edge.id}><polyline points={edge.points.map((p: { x: number; y: number }) => `${p.x},${p.y}`).join(" ")} fill="none" stroke={edge.kind === "true" ? "#6ad6a4" : edge.kind === "false" ? "#f08d98" : "#8499ac"} strokeWidth="2" strokeDasharray={edge.kind === "back" ? "6 4" : undefined} markerEnd={`url(#${marker})`} />{edge.kind !== "next" && <text x={edge.x} y={edge.y} className="logic-edge-label" textAnchor="middle">{edge.kind}</text>}</g>)}</svg>
      {layout.nodes.map(node => <button key={node.id} className={`logic-node logic-node-${node.kind}${node.reachable ? "" : " logic-unreachable"}`} style={{ left: node.x, top: node.y }} aria-pressed={active === node.id} aria-describedby={`${marker}-node-${node.ordinal}`} title={`${node.kind}: ${node.label}`} onClick={() => { setActive(node.id); onRange(node.range); }}><small>{node.kind.replaceAll("_", " ")}{!node.reachable && " · unreachable"}</small><span>{node.label}</span></button>)}
    </div></div></div>
    <details className="logic-relationships"><summary>Control flow relationships</summary><ul>{layout.nodes.map(node => {
      const outgoing = layout.edges.filter(edge => edge.from === node.id);
      return <li key={node.id} id={`${marker}-node-${node.ordinal}`}><strong>{node.label}.</strong> {outgoing.length ? outgoing.map(edge => `${edge.kind} → ${layout.nodes.find(target => target.id === edge.to)?.label}`).join("; ") : "No outgoing edges."}</li>;
    })}</ul></details></div>;
}

function SpringPanel({ scope, file, onRange }: { scope: LogicScope; file: Functions; onRange(range: LogicRange): void }) {
  const result = useRead<SpringResult>(scope, "/spring");
  if (result.value && (result.value.path !== file.path || result.value.contentSha256 !== file.contentSha256)) return <p role="alert">Spring source scope mismatch.</p>;
  return <section className="logic-spring"><h3>Spring source evidence</h3>{result.error ? <p role="status">{result.error}</p> : !result.value ? <p>Loading Spring evidence…</p> : <><p>{result.value.springCoverage ?? "Spring evidence unavailable"} · {result.value.springReasons.join(", ")}</p>{result.value.evidence?.endpoints.map((endpoint, i) => <div key={i}><strong>{endpoint.httpMethod ?? "Unresolved method"} {endpoint.path}</strong>{endpoint.pathRanges.map((range, index) => <button key={index} className="logic-link" onClick={() => onRange(range)}>Line {range.start.line}</button>)}</div>)}{result.value.evidence?.evidence.map(item => <button className="logic-evidence" key={item.id} onClick={() => onRange(item.range)}>{item.kind === "call" ? `${item.methodName} · ${item.resolution} · ${item.reason}` : item.kind === "annotation" ? `${item.name.text} · ${item.name.identity}${item.mapping?.reason ? ` · ${item.mapping.reason}` : ""}` : item.kind} · line {item.range.start.line}</button>)}</>}</section>;
}
