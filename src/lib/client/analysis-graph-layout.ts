import dagre from "@dagrejs/dagre";
import type { DependencyGraph } from "./analysis-explorer";

export const MAX_GRAPH_NODES = 200;
export const MAX_GRAPH_EDGES = 500;
const NODE_WIDTH = 244;
const NODE_HEIGHT = 82;
const MARGIN = 48;

export type GraphView = "full" | "focused";
export type PositionedGraphNode = DependencyGraph["graph"]["nodes"][number] & { x: number; y: number; group: string };
export type PositionedGraphEdge = DependencyGraph["graph"]["edges"][number] & { cycle: boolean };
export interface GraphLayout {
  nodes: PositionedGraphNode[];
  edges: PositionedGraphEdge[];
  cyclePaths: Set<string>;
  width: number;
  height: number;
  view: GraphView;
}

/** Uses actual dependency direction and paths. Input sorting makes layout stable between equal responses. */
export function layoutDependencyGraph(graph: DependencyGraph): GraphLayout {
  const nodes = graph.graph.nodes.slice(0, MAX_GRAPH_NODES).slice().sort((a, b) => compare(a.path, b.path) || compare(a.id, b.id));
  const ids = new Set(nodes.map((node) => node.id));
  const cyclePaths = new Set(graph.graph.cycles.components.flat());
  const cyclePairs = getCyclePairs(graph);
  const edges = graph.graph.edges.slice(0, MAX_GRAPH_EDGES)
    .filter((edge) => ids.has(edge.sourceFileId) && ids.has(edge.targetFileId))
    .slice().sort((a, b) => compare(a.sourceFileId, b.sourceFileId) || compare(a.targetFileId, b.targetFileId))
    .map((edge) => ({ ...edge, cycle: cyclePairs.has(pair(edge.sourceFileId, edge.targetFileId)) }));
  return runDagre(nodes, edges, cyclePaths, "full");
}

/** Selected file and direct neighbors only. Full graph remains available in the source result. */
export function layoutFocusedDependencies(layout: GraphLayout, selectedFileId: string | null): GraphLayout {
  const selected = layout.nodes.find((node) => node.id === selectedFileId);
  if (!selected) return { ...layout, nodes: [], edges: [], view: "focused", width: 720, height: 420 };
  const edges = layout.edges.filter((edge) => edge.sourceFileId === selected.id || edge.targetFileId === selected.id);
  const ids = new Set([selected.id, ...edges.flatMap((edge) => [edge.sourceFileId, edge.targetFileId])]);
  const nodes = layout.nodes.filter((node) => ids.has(node.id));
  const incoming = new Set(edges.filter((edge) => edge.targetFileId === selected.id && edge.sourceFileId !== selected.id).map((edge) => edge.sourceFileId));
  const outgoing = new Set(edges.filter((edge) => edge.sourceFileId === selected.id && edge.targetFileId !== selected.id).map((edge) => edge.targetFileId));
  const arranged = runDagre(nodes, edges, layout.cyclePaths, "focused");
  return {
    ...arranged,
    nodes: arranged.nodes.map((node) => ({ ...node, group: node.id === selected.id ? "selected file" : incoming.has(node.id) && outgoing.has(node.id) ? "incoming and outgoing" : incoming.has(node.id) ? "incoming dependencies" : "outgoing dependencies" })),
  };
}

function runDagre(
  sourceNodes: DependencyGraph["graph"]["nodes"],
  sourceEdges: PositionedGraphEdge[],
  cyclePaths: Set<string>,
  view: GraphView,
): GraphLayout {
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: "LR", ranker: "network-simplex", nodesep: view === "focused" ? 34 : 26, ranksep: 100, edgesep: 18, marginx: MARGIN, marginy: MARGIN });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of sourceNodes) graph.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const [index, edge] of sourceEdges.entries()) graph.setEdge(edge.sourceFileId, edge.targetFileId, { weight: edge.referenceCount }, `${edge.sourceFileId}:${edge.targetFileId}:${index}`);
  dagre.layout(graph);

  const nodes = sourceNodes.map((node) => {
    const position = graph.node(node.id) as { x: number; y: number } | undefined;
    return { ...node, x: position?.x ?? MARGIN + NODE_WIDTH / 2, y: position?.y ?? MARGIN + NODE_HEIGHT / 2, group: directory(node.path) };
  });
  const bounds = graph.graph() as { width?: number; height?: number };
  return {
    nodes,
    edges: sourceEdges,
    cyclePaths,
    width: Math.max(720, Math.ceil((bounds.width ?? 0) + MARGIN)),
    height: Math.max(420, Math.ceil((bounds.height ?? 0) + MARGIN)),
    view,
  };
}

function getCyclePairs(graph: DependencyGraph): Set<string> {
  const pairs = new Set<string>();
  for (const component of graph.graph.cycles.components) {
    const members = new Set(component);
    for (const edge of graph.graph.edges) {
      if (members.has(edge.sourcePath) && members.has(edge.targetPath) && (component.length > 1 || edge.sourcePath === edge.targetPath)) {
        pairs.add(pair(edge.sourceFileId, edge.targetFileId));
      }
    }
  }
  return pairs;
}

export function isTestFilePath(path: string): boolean {
  return /(?:^|\/)(?:__tests__|__test__|test|tests)(?:\/|$)/i.test(path) || /(?:^|[./_-])(?:test|spec)\.[^/]+$/i.test(path);
}

export function filterGraphLayout(layout: GraphLayout, query: string, excludeTests: boolean): { nodes: PositionedGraphNode[]; edges: PositionedGraphEdge[]; hiddenNodes: number; hiddenEdges: number } {
  const needle = query.trim().toLowerCase();
  const nodes = layout.nodes.filter((node) => (!needle || node.path.toLowerCase().includes(needle)) && (!excludeTests || !isTestFilePath(node.path)));
  const ids = new Set(nodes.map((node) => node.id));
  const edges = layout.edges.filter((edge) => ids.has(edge.sourceFileId) && ids.has(edge.targetFileId));
  return { nodes, edges, hiddenNodes: layout.nodes.length - nodes.length, hiddenEdges: layout.edges.length - edges.length };
}

function directory(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "." : path.slice(0, slash) || "/";
}
function pair(source: string, target: string): string { return `${source}\u0000${target}`; }
function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
