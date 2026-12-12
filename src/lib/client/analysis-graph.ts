import type { DependencyGraph } from "./analysis-explorer";

export const MAX_GRAPH_NODES = 200;
export const MAX_GRAPH_EDGES = 500;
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

const LANE_COUNT = 6;
const LANE_WIDTH = 184;
const NODE_ROW_HEIGHT = 39;
const GROUP_GAP = 20;
const TOP = 40;

/** Directory-grouped, deterministic overview. All API-bounded nodes and edges remain available. */
export function layoutDependencyGraph(graph: DependencyGraph, width = 1_104, height = 440): GraphLayout {
  const sourceNodes = graph.graph.nodes.slice(0, MAX_GRAPH_NODES).slice().sort((a, b) => compare(directory(a.path), directory(b.path)) || compare(a.path, b.path) || compare(a.id, b.id));
  const groups = new Map<string, typeof sourceNodes>();
  for (const node of sourceNodes) {
    const name = directory(node.path);
    const group = groups.get(name) ?? [];
    group.push(node);
    groups.set(name, group);
  }

  const lanes = Array.from({ length: LANE_COUNT }, () => ({ y: TOP, nodes: [] as PositionedGraphNode[] }));
  for (const [name, members] of [...groups.entries()].sort(([a], [b]) => compare(a, b))) {
    const laneIndex = lanes.reduce((best, lane, index, all) => lane.y < all[best].y ? index : best, 0);
    const lane = lanes[laneIndex];
    const x = laneIndex * LANE_WIDTH;
    const startY = lane.y;
    members.forEach((node, index) => lane.nodes.push({ ...node, group: name, x: x + LANE_WIDTH / 2, y: startY + 28 + index * NODE_ROW_HEIGHT }));
    lane.y += 35 + members.length * NODE_ROW_HEIGHT + GROUP_GAP;
  }
  const nodes = lanes.flatMap((lane) => lane.nodes).sort((a, b) => compare(a.path, b.path) || compare(a.id, b.id));
  const ids = new Set(nodes.map((node) => node.id));
  const cyclePaths = new Set(graph.graph.cycles.components.flat());
  const cyclePairs = new Set<string>();
  for (const component of graph.graph.cycles.components) {
    const members = new Set(component);
    for (const edge of graph.graph.edges) {
      if (members.has(edge.sourcePath) && members.has(edge.targetPath) && (component.length > 1 || edge.sourcePath === edge.targetPath)) {
        cyclePairs.add(`${edge.sourceFileId}\u0000${edge.targetFileId}`);
      }
    }
  }
  const edges = graph.graph.edges.slice(0, MAX_GRAPH_EDGES)
    .filter((edge) => ids.has(edge.sourceFileId) && ids.has(edge.targetFileId))
    .map((edge) => ({ ...edge, cycle: cyclePairs.has(`${edge.sourceFileId}\u0000${edge.targetFileId}`) }));
  return { nodes, edges, cyclePaths, width: Math.max(width, LANE_COUNT * LANE_WIDTH), height: Math.max(height, ...lanes.map((lane) => lane.y)), view: "full" };
}

/** Selected file plus its immediate incoming/outgoing neighbors; no other nodes are implied. */
export function layoutFocusedDependencies(layout: GraphLayout, selectedFileId: string | null): GraphLayout {
  const selected = layout.nodes.find((node) => node.id === selectedFileId);
  if (!selected) return { ...layout, nodes: [], edges: [], view: "focused" };
  const incident = layout.edges.filter((edge) => edge.sourceFileId === selected.id || edge.targetFileId === selected.id);
  const incoming = new Set(incident.filter((edge) => edge.targetFileId === selected.id && edge.sourceFileId !== selected.id).map((edge) => edge.sourceFileId));
  const outgoing = new Set(incident.filter((edge) => edge.sourceFileId === selected.id && edge.targetFileId !== selected.id).map((edge) => edge.targetFileId));
  const both = new Set([...incoming].filter((id) => outgoing.has(id)));
  const nodes: PositionedGraphNode[] = [{ ...selected, x: layout.width / 2, y: 86, group: "selected" }];
  const place = (ids: Set<string>, x: number, group: string) => [...ids].filter((id) => !both.has(id)).map((id) => layout.nodes.find((node) => node.id === id)).filter((node): node is PositionedGraphNode => Boolean(node)).sort((a, b) => compare(a.path, b.path)).forEach((node, index) => nodes.push({ ...node, x, y: 150 + index * NODE_ROW_HEIGHT, group }));
  place(incoming, layout.width * .2, "incoming");
  place(outgoing, layout.width * .8, "outgoing");
  [...both].map((id) => layout.nodes.find((node) => node.id === id)).filter((node): node is PositionedGraphNode => Boolean(node)).sort((a, b) => compare(a.path, b.path)).forEach((node, index) => nodes.push({ ...node, x: layout.width / 2, y: 176 + index * NODE_ROW_HEIGHT, group: "incoming and outgoing" }));
  const included = new Set(nodes.map((node) => node.id));
  // Keep only the selected file's direct references. Self-loops remain visible.
  const edges = incident.filter((edge) => included.has(edge.sourceFileId) && included.has(edge.targetFileId));
  return { ...layout, nodes, edges, height: Math.max(320, ...nodes.map((node) => node.y + 42)), view: "focused" };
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

export function dependencyTargetLabel(input: { resolutionStatus: string; specifier: string | null; targetPath: string | null }): string {
  if ((input.resolutionStatus === "internal" || input.resolutionStatus === "local") && input.targetPath) return input.targetPath;
  if (input.resolutionStatus === "unresolved") return input.specifier ? `Unresolved target: ${input.specifier}` : "Unresolved target (specifier unavailable)";
  return input.specifier ?? input.targetPath ?? `${input.resolutionStatus} reference`;
}

function directory(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "." : path.slice(0, slash) || "/";
}

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
