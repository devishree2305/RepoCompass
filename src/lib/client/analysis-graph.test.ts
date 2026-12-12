import { describe, expect, it } from "vitest";
import { layoutDependencyGraph } from "./analysis-graph";
import type { DependencyGraph } from "./analysis-explorer";

function graph(): DependencyGraph {
  const node = (i: number) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, path: `src/${i}.ts`, outcome: "analyzed" });
  const nodes = [node(1), node(2)];
  return { repositoryId: "00000000-0000-4000-8000-000000000001", snapshotId: "00000000-0000-4000-8000-000000000002", analysisRunId: "00000000-0000-4000-8000-000000000003", pipelineVersion: "m6.4", parserVersion: "5.9.3", status: "partial", coverage: {}, graph: { nodes, edges: [{ sourceFileId: nodes[0].id, targetFileId: nodes[1].id, sourcePath: nodes[0].path, targetPath: nodes[1].path, referenceCount: 2, typeOnlyReferenceCount: 1, potentiallyRuntimeReferenceCount: 1, evidence: [] }], cycles: { components: [[nodes[0].path, nodes[1].path]], basis: "partial", analysisCoverageComplete: false, responseTruncated: true, absenceIsMeaningful: false }, truncation: { truncated: true, nodesReturned: 2, nodesOmitted: 1, edgesReturned: 1, edgesOmitted: 2 } } };
}

describe("layoutDependencyGraph", () => {
  it("lays out deterministically, preserves directed edges, and identifies cycle paths", () => {
    const data = graph(); const first = layoutDependencyGraph(data); const second = layoutDependencyGraph(data);
    expect(first.nodes).toEqual(second.nodes);
    expect(first.edges[0]).toMatchObject({ sourceFileId: data.graph.nodes[0].id, targetFileId: data.graph.nodes[1].id });
    expect(first.cyclePaths.has("src/1.ts")).toBe(true);
  });
  it("bounds rendered nodes and excludes edges with omitted endpoints", () => {
    const data = graph(); data.graph.nodes = Array.from({ length: 205 }, (_, i) => ({ id: `${i}`, path: `f/${i}.ts`, outcome: "analyzed" }));
    data.graph.edges = [{ sourceFileId: data.graph.nodes[0].id, targetFileId: "omitted", sourcePath: "f/0.ts", targetPath: "f/204.ts", referenceCount: 1, typeOnlyReferenceCount: 0, potentiallyRuntimeReferenceCount: 1, evidence: [] }];
    const result = layoutDependencyGraph(data);
    expect(result.nodes).toHaveLength(200);
    expect(result.edges).toHaveLength(0);
  });
  it("caps rendered edges at the API's default graph bound", () => {
    const data = graph();
    data.graph.edges = Array.from({ length: 501 }, () => ({ ...graph().graph.edges[0] }));
    expect(layoutDependencyGraph(data).edges).toHaveLength(500);
  });
});
