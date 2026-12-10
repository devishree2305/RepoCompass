import { describe, expect, it } from "vitest";
import core from "./typescript-parser-core.cjs";
import { buildDependencyGraph, type DependencyGraphFile } from "./dependency-graph";

const parse = core.parseSource;
function file(path: string, source: string): DependencyGraphFile {
  return { path, analysis: parse(path, source) };
}

describe("dependency graph construction", () => {
  it("aggregates reference evidence and exposes deterministic incoming and outgoing relationships", () => {
    const graph = buildDependencyGraph([
      file("src/z.ts", 'import { a } from "./a";'),
      file("src/a.ts", 'import { b } from "./b"; import type { TypeB } from "./b";'),
      file("src/b.ts", "export const b = 1;"),
      file("src/isolated.ts", "export const isolated = true;"),
    ]);
    expect(graph.edges.map(({ from, to }) => [from, to])).toEqual([
      ["src/a.ts", "src/b.ts"],
      ["src/z.ts", "src/a.ts"],
    ]);
    expect(graph.edges[0]).toMatchObject({ referenceCount: 2, typeOnlyReferenceCount: 1, potentiallyRuntimeReferenceCount: 1 });
    expect(graph.edges[0].evidence).toHaveLength(2);
    expect(graph.nodes.find(({ path }) => path === "src/a.ts")).toMatchObject({ incoming: ["src/z.ts"], outgoing: ["src/b.ts"] });
    expect(graph.nodes.find(({ path }) => path === "src/isolated.ts")).toMatchObject({ incoming: [], outgoing: [] });
    expect(graph.coverage.complete).toBe(true);
  });

  it("detects multi-file strongly connected components and self-loops without enumerating cycles", () => {
    const graph = buildDependencyGraph([
      file("src/a.ts", 'import "./b"; import "./c";'),
      file("src/b.ts", 'import "./a";'),
      file("src/c.ts", 'import "./a";'),
      file("src/self.ts", 'import "./self";'),
      file("src/isolated.ts", "export const solo = true;"),
    ]);
    expect(graph.cyclicComponents).toEqual([["src/a.ts", "src/b.ts", "src/c.ts"], ["src/self.ts"]]);
  });

  it("does not present observed cycles as proof when other references are incomplete", () => {
    const graph = buildDependencyGraph([
      file("src/a.ts", 'import "./b"; import "./not-indexed";'),
      file("src/b.ts", 'import "./a";'),
    ]);
    expect(graph.cyclicComponents).toEqual([["src/a.ts", "src/b.ts"]]);
    expect(graph.coverage).toMatchObject({ complete: false, incompleteReasons: ["unresolved_reference"] });
  });

  it("reports external, unresolved, ambiguous, local, and unsupported references", () => {
    const graph = buildDependencyGraph([
      file("src/index.ts", [
        'import "react";',
        'import "node:fs";',
        'import "./missing";',
        'import "./ambiguous";',
        'import(runtimePath);',
        'export { local };',
        "const local = 1;",
      ].join("\n")),
      file("src/ambiguous.js", "export const js = 1;"),
      file("src/ambiguous.ts", "export const ts = 1;"),
    ]);
    expect(graph.resolutions.map(({ status }) => status).sort()).toEqual([
      "ambiguous", "external", "external", "local", "unresolved", "unsupported",
    ]);
    expect(graph.resolutions.filter(({ status }) => status === "external").map(({ externalKind }) => externalKind).sort())
      .toEqual(["bare_package", "node_builtin"]);
    expect(graph.coverage).toMatchObject({ complete: false, incompleteReasons: [
      "ambiguous_reference", "bare_specifier_context_unavailable", "unresolved_reference", "unsupported_reference",
    ] });
  });

  it("marks malformed or parser-truncated source as partial instead of claiming complete coverage", () => {
    const malformed = file("src/broken.ts", "export function broken( {");
    const graph = buildDependencyGraph([malformed]);
    expect(graph.nodes[0]?.analysisState).toBe("partial");
    expect(graph.coverage).toMatchObject({ complete: false, incompleteReasons: ["parser_diagnostics"] });
  });

  it("reports skipped files and bounded reference truncation", () => {
    const files = [file("src/a.ts", 'import "./b"; import "./b";'), file("src/b.ts", "export const b = 1;")];
    const graph = buildDependencyGraph(files, { maxFiles: 1, maxReferences: 0, maxSkippedPathSamples: 1 });
    expect(graph.coverage).toMatchObject({
      complete: false,
      skippedFileCount: 1,
      skippedFiles: [{ path: "src/b.ts", reason: "graph_file_limit" }],
      skippedPathSamplesTruncated: false,
      processedReferenceCount: 0,
      skippedReferenceCount: 2,
      incompleteReasons: ["graph_file_limit", "graph_reference_limit"],
    });
  });

  it("keeps manifest targets outside the selected graph explicitly incomplete", () => {
    const graph = buildDependencyGraph([
      file("src/a.ts", 'import "./b";'),
      file("src/b.ts", "export const b = true;"),
    ], { maxFiles: 1 });
    expect(graph.resolutions[0]).toMatchObject({ status: "unsupported", targetPath: "src/b.ts", reason: "graph_target_limit" });
    expect(graph.coverage).toMatchObject({ complete: false, incompleteReasons: ["graph_file_limit", "graph_target_limit"] });
  });

  it("rejects invalid limits and duplicate paths without silently selecting one", () => {
    expect(() => buildDependencyGraph([], { maxFiles: -1 })).toThrow(RangeError);
    expect(buildDependencyGraph([file("src/a.ts", ""), file("src/a.ts", "")]).coverage)
      .toMatchObject({ complete: false, skippedFileCount: 2, incompleteReasons: ["duplicate_path"] });
  });
});
