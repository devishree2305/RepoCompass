import { describe, expect, it } from "vitest";
import { dependencyTargetLabel } from "./analysis-graph";
import { filterGraphLayout, isTestFilePath, layoutDependencyGraph, layoutFocusedDependencies } from "./analysis-graph-layout";
import type { DependencyGraph } from "./analysis-explorer";

function makeGraph(count = 4): DependencyGraph {
  const node = (i: number) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, path: i === 4 ? "src/util.test.ts" : i === 3 ? "lib/alone.ts" : `src/${i}/index.ts`, outcome: "analyzed" });
  const nodes = Array.from({ length: count }, (_, index) => node(index + 1));
  const edge = (from: number, to: number) => ({ sourceFileId: nodes[from - 1].id, targetFileId: nodes[to - 1].id, sourcePath: nodes[from - 1].path, targetPath: nodes[to - 1].path, referenceCount: 1, typeOnlyReferenceCount: 0, potentiallyRuntimeReferenceCount: 1, evidence: [{ kind: "import", typeOnly: false, startOffset: 1 }] });
  const edges = nodes.length >= 4 ? [edge(1, 2), edge(2, 1), edge(1, 1), edge(2, 4)] : [edge(1, 2)];
  return { repositoryId: "00000000-0000-4000-8000-000000000001", snapshotId: "00000000-0000-4000-8000-000000000002", analysisRunId: "00000000-0000-4000-8000-000000000003", pipelineVersion: "m6.4", parserVersion: "5.9.3", status: "partial", coverage: {}, graph: { nodes, edges, cycles: { components: [[nodes[0].path, nodes[1].path], [nodes[0].path]], basis: "partial", analysisCoverageComplete: false, responseTruncated: true, absenceIsMeaningful: false }, truncation: { truncated: true, nodesReturned: nodes.length, nodesOmitted: 0, edgesReturned: edges.length, edgesOmitted: 0 } } };
}

describe("directory-grouped and focused graph layouts", () => {
  it("uses deterministic dependency-directed positions, groups file context by real directory, and preserves edges and cycles", () => {
    const data = makeGraph(); const first = layoutDependencyGraph(data); const second = layoutDependencyGraph(data);
    expect(first.nodes).toEqual(second.nodes);
    expect(first.edges.map((edge) => [edge.sourceFileId, edge.targetFileId])).toEqual(data.graph.edges.map((edge) => [edge.sourceFileId, edge.targetFileId]).sort(([a, b], [c, d]) => a.localeCompare(c) || b.localeCompare(d)));
    expect(first.nodes.find((node) => node.path === "src/1/index.ts")?.group).toBe("src/1");
    expect(first.cyclePaths.has("src/1/index.ts")).toBe(true);
    expect(first.edges.find((edge) => edge.sourceFileId === edge.targetFileId)?.cycle).toBe(true);
    expect(first.width).toBeGreaterThan(0); expect(first.height).toBeGreaterThan(0);
    expect(first.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true);
  });

  it("builds a focused neighborhood with incoming, outgoing, bidirectional, and self-loop references", () => {
    const full = layoutDependencyGraph(makeGraph());
    const focused = layoutFocusedDependencies(full, full.nodes.find((node) => node.path === "src/1/index.ts")!.id);
    expect(focused.view).toBe("focused");
    const selected = full.nodes.find((node) => node.path === "src/1/index.ts")!;
    const neighbor = full.nodes.find((node) => node.path === "src/2/index.ts")!;
    expect(focused.nodes.map((node) => node.id).sort()).toEqual([selected.id, neighbor.id].sort());
    expect(focused.edges).toHaveLength(3);
    expect(focused.edges.some((edge) => edge.sourceFileId === edge.targetFileId)).toBe(true);
    expect(focused.nodes.find((node) => node.id === selected.id)?.group).toBe("selected file");
    expect(focused.nodes.find((node) => node.id === neighbor.id)?.group).toBe("incoming and outgoing");
  });

  it("keeps disconnected files in the full view and reports an empty focused neighborhood safely", () => {
    const full = layoutDependencyGraph(makeGraph());
    expect(full.nodes.some((node) => node.path === "lib/alone.ts")).toBe(true);
    const focused = layoutFocusedDependencies(full, full.nodes.find((node) => node.path === "lib/alone.ts")!.id);
    expect(focused.nodes).toHaveLength(1);
    expect(focused.edges).toHaveLength(0);
  });

  it("places incoming files, the selected file, and outgoing files in distinct dependency groups", () => {
    const data = makeGraph(4);
    data.graph.edges = [
      { ...data.graph.edges[0], sourceFileId: data.graph.nodes[0].id, sourcePath: data.graph.nodes[0].path, targetFileId: data.graph.nodes[1].id, targetPath: data.graph.nodes[1].path },
      { ...data.graph.edges[0], sourceFileId: data.graph.nodes[1].id, sourcePath: data.graph.nodes[1].path, targetFileId: data.graph.nodes[3].id, targetPath: data.graph.nodes[3].path },
    ];
    const full = layoutDependencyGraph(data);
    const focused = layoutFocusedDependencies(full, data.graph.nodes[1].id);
    const incoming = focused.nodes.find((node) => node.id === data.graph.nodes[0].id)!;
    const selected = focused.nodes.find((node) => node.id === data.graph.nodes[1].id)!;
    const outgoing = focused.nodes.find((node) => node.id === data.graph.nodes[3].id)!;
    expect([incoming.group, selected.group, outgoing.group]).toEqual(["incoming dependencies", "selected file", "outgoing dependencies"]);
    expect(incoming.x).toBeLessThan(selected.x);
    expect(outgoing.x).toBeGreaterThan(selected.x);
    expect(focused.edges.map((edge) => [edge.sourceFileId, edge.targetFileId])).toEqual([[incoming.id, selected.id], [selected.id, outgoing.id]]);
  });

  it("does not label an edge between different cycle components as a cycle edge", () => {
    const data = makeGraph();
    data.graph.cycles.components = [[data.graph.nodes[0].path, data.graph.nodes[1].path], [data.graph.nodes[2].path, data.graph.nodes[3].path]];
    const crossing = { ...data.graph.edges[0], sourceFileId: data.graph.nodes[1].id, sourcePath: data.graph.nodes[1].path, targetFileId: data.graph.nodes[2].id, targetPath: data.graph.nodes[2].path };
    data.graph.edges = [crossing];
    expect(layoutDependencyGraph(data).edges[0].cycle).toBe(false);
  });

  it("filters by path and optional test-file policy without changing the source graph", () => {
    const full = layoutDependencyGraph(makeGraph());
    const filtered = filterGraphLayout(full, "src/1", true);
    expect(filtered.nodes.map((node) => node.path)).toEqual(["src/1/index.ts"]);
    expect(filtered.hiddenNodes).toBe(3);
    expect(filtered.hiddenEdges).toBe(full.edges.length - 1);
    expect(full.nodes).toHaveLength(4);
    expect(isTestFilePath("src/x.spec.ts")).toBe(true);
    expect(isTestFilePath("src/__tests__/x.ts")).toBe(true);
    expect(isTestFilePath("src/latest.ts")).toBe(false);
  });

  it("bounds dense graph rendering while retaining every in-bound edge", () => {
    const data = makeGraph(210);
    data.graph.edges = Array.from({ length: 600 }, (_, index) => {
      const from = index % 200, to = (from + 1) % 200;
      return { sourceFileId: data.graph.nodes[from].id, targetFileId: data.graph.nodes[to].id, sourcePath: data.graph.nodes[from].path, targetPath: data.graph.nodes[to].path, referenceCount: 1, typeOnlyReferenceCount: index % 2, potentiallyRuntimeReferenceCount: index % 2 ? 0 : 1, evidence: [] };
    });
    const result = layoutDependencyGraph(data);
    expect(result.nodes).toHaveLength(200);
    expect(result.edges).toHaveLength(500);
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
    expect(result.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true);
  });
});

describe("dependency target wording", () => {
  it("prefers a known local path and reserves unresolved wording for unresolved results", () => {
    expect(dependencyTargetLabel({ resolutionStatus: "internal", specifier: "./known", targetPath: "src/known.ts" })).toBe("src/known.ts");
    expect(dependencyTargetLabel({ resolutionStatus: "local", specifier: null, targetPath: "src/local.ts" })).toBe("src/local.ts");
    expect(dependencyTargetLabel({ resolutionStatus: "unresolved", specifier: "./missing", targetPath: null })).toBe("Unresolved target: ./missing");
  });
});
