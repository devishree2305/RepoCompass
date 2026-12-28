import dagre from "@dagrejs/dagre";
import { LOGIC_LIMITS, type LogicFunctionResult, type LogicGraph, type LogicRange } from "../logic/contracts";
import type { LogicRun } from "../logic/persistence";
import type { SpringEvidencePayload } from "../logic/java-spring";
import type { FileNode } from "./file-explorer";

export type LogicScope = { repositoryId: string; snapshotId: string; runId?: string; fileId?: string };
export type Run = LogicRun & { published: boolean; supported: boolean };
export type Status = LogicScope & { runs: Run[]; runsTruncated: boolean };
export type FileResult = Required<LogicScope> & { path: string; contentSha256: string | null; language: string; coverage: string; reasons: string[]; springCoverage: string | null; springReasons: string[] };
export type Functions = FileResult & { items: Pick<LogicFunctionResult, "definition" | "coverage" | "reasons">[]; nextCursor: string | null };
export type GraphResult = FileResult & { function: LogicFunctionResult };
export type SpringResult = FileResult & { evidence: Pick<SpringEvidencePayload, "declarations" | "evidence" | "endpoints" | "diagnostics"> | null };

export function supportsLogicFile(file: Pick<FileNode, "fileType" | "extension">): boolean {
  return file.fileType === "source" && [".js", ".jsx", ".ts", ".tsx", ".java"].includes(file.extension?.toLowerCase() ?? "");
}

export function matchesScope(value: unknown, scope: LogicScope): boolean {
  return !!value && typeof value === "object" && Object.entries(scope).every(([key, id]) => (value as Record<string, unknown>)[key] === id);
}

export async function readLogic<T>(scope: LogicScope, path: string, signal: AbortSignal, cursor?: string, fetcher = fetch): Promise<T> {
  const params = new URLSearchParams({ snapshotId: scope.snapshotId });
  if (scope.runId) params.set("runId", scope.runId);
  if (scope.fileId) params.set("fileId", scope.fileId);
  if (path === "/functions") params.set("limit", "12");
  if (cursor) params.set("cursor", cursor);
  const response = await fetcher(`/api/repositories/${encodeURIComponent(scope.repositoryId)}/logic${path}?${params}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(response.status === 404 ? "No published result for this selection." : response.status === 503 ? "Logic is disabled, unavailable, or the response exceeded its limit." : "Logic request failed.");
  const value: unknown = await response.json();
  if (!matchesScope(value, scope)) throw new Error("Logic response scope mismatch.");
  return value as T;
}

export function sourceSelection(range: LogicRange | null, source: string | null) {
  if (!range || source === null) return null;
  const { start, end } = range;
  if (!Number.isSafeInteger(start.offset) || !Number.isSafeInteger(end.offset) || start.offset < 0 || end.offset <= start.offset || end.offset > source.length) return null;
  for (const position of [start, end]) {
    const before = source.charCodeAt(position.offset - 1), after = source.charCodeAt(position.offset);
    if ((before === 13 && after === 10) || (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)) return null;
    const lines = source.slice(0, position.offset).split(/\r\n|[\r\n\u2028\u2029]/);
    if (position.line !== lines.length || position.column !== lines[lines.length - 1].length + 1) return null;
  }
  return { start: start.offset, end: end.offset };
}

export function layoutLogicGraph(graph: LogicGraph) {
  if (graph.nodes.length > LOGIC_LIMITS.nodesPerFunction || graph.edges.length > LOGIC_LIMITS.edgesPerFunction) throw new Error("Graph exceeds rendering limits.");
  const layout = new dagre.graphlib.Graph({ multigraph: true }).setGraph({ rankdir: "TB", nodesep: 44, ranksep: 62, marginx: 24, marginy: 24 }).setDefaultEdgeLabel(() => ({}));
  const nodes = [...graph.nodes].sort((a, b) => a.ordinal - b.ordinal);
  const edges = [...graph.edges].sort((a, b) => a.ordinal - b.ordinal);
  for (const node of nodes) layout.setNode(node.id, { width: 216, height: 72 });
  for (const edge of edges) {
    if (!layout.hasNode(edge.from) || !layout.hasNode(edge.to)) throw new Error("Graph edge has an unknown endpoint.");
    layout.setEdge(edge.from, edge.to, { width: 46, height: 16 }, edge.id);
  }
  dagre.layout(layout);
  return { nodes: nodes.map(node => ({ ...node, x: layout.node(node.id).x - 108, y: layout.node(node.id).y - 36 })),
    edges: edges.map(edge => ({ ...edge, ...layout.edge(edge.from, edge.to, edge.id) })), width: layout.graph().width ?? 240, height: layout.graph().height ?? 100 };
}
