import type { DependencyGraph } from "./analysis-explorer";

export const MAX_GRAPH_NODES = 200;
export const MAX_GRAPH_EDGES = 500;
export type PositionedGraphNode = DependencyGraph["graph"]["nodes"][number] & { x: number; y: number };
export function layoutDependencyGraph(graph: DependencyGraph, width = 720, height = 300): {
  nodes: PositionedGraphNode[]; edges: DependencyGraph["graph"]["edges"]; cyclePaths: Set<string>;
} {
  const nodes = graph.graph.nodes.slice(0, MAX_GRAPH_NODES).map((node, index, all) => ({
    ...node,
    x: width / 2 + Math.cos(index * Math.PI * 2 / Math.max(1, all.length)) * Math.min(210, all.length * 5),
    y: height / 2 + Math.sin(index * Math.PI * 2 / Math.max(1, all.length)) * 115,
  }));
  const ids = new Set(nodes.map((node) => node.id));
  const edges = graph.graph.edges.slice(0, MAX_GRAPH_EDGES).filter((edge) => ids.has(edge.sourceFileId) && ids.has(edge.targetFileId));
  return { nodes, edges, cyclePaths: new Set(graph.graph.cycles.components.flat()) };
}
