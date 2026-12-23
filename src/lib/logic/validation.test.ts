import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  LOGIC_LIMITS, LOGIC_SCHEMA_VERSION, type LogicEdge, type LogicFileIdentity,
  type LogicGraph, type LogicNode, type LogicNodeKind, type LogicRange,
} from "./contracts";
import { edgeId, functionId, graphId, nodeId } from "./identity";
import { LogicSourceIndex } from "./source-ranges";
import { validateLogicFileIdentity, validateLogicFileUsage, validateLogicResult, validateLogicRunUsage } from "./validation";

const source = "function f() { x(); return; }";
const ranges = new LogicSourceIndex(source);

function fixture(text = source) {
  const index = new LogicSourceIndex(text);
  const file: LogicFileIdentity = {
    repositoryId: "repo", snapshotId: "snapshot", logicRunId: "run", fileId: "file",
    relativePath: "src/f.ts", contentSha256: createHash("sha256").update(text).digest("hex"),
    language: "typescript", schemaVersion: LOGIC_SCHEMA_VERSION, extractorVersion: "typescript-cfg-1",
  };
  const definition = {
    id: "", name: "f", declaration: index.range(0, text.length),
    body: index.range(text.indexOf("{") + 1, text.lastIndexOf("}")),
  };
  definition.id = functionId(file, definition);
  return { file, definition, coverage: "complete" as "complete" | "partial" | "unsupported",
    reasons: [] as string[], graph: { id: graphId(definition.id), nodes: [], edges: [] } as LogicGraph };
}

function addNode(graph: LogicGraph, kind: LogicNodeKind, range: LogicRange | null,
  reachable = true, reason: LogicNode["reason"] = null): LogicNode {
  const node: LogicNode = { id: "", ordinal: graph.nodes.length, kind, range, label: kind, reachable, reason };
  node.id = nodeId(graph.id, node);
  graph.nodes.push(node);
  return node;
}

function addEdge(graph: LogicGraph, kind: LogicEdge["kind"], from: LogicNode, to: LogicNode) {
  const edge: LogicEdge = { id: "", ordinal: graph.edges.length, kind, from: from.id, to: to.id };
  edge.id = edgeId(graph.id, edge);
  graph.edges.push(edge);
  return edge;
}

function terminals(graph: LogicGraph, normal = true, exceptional = false) {
  return {
    entry: addNode(graph, "entry", null),
    normal: addNode(graph, "normal_exit", null, normal),
    exceptional: addNode(graph, "exceptional_exit", null, exceptional),
  };
}

function linear() {
  const result = fixture();
  const { graph } = result;
  const { entry, normal } = terminals(graph);
  const statement = addNode(graph, "statement", ranges.range(15, 19));
  const returned = addNode(graph, "return", ranges.range(20, 27));
  addEdge(graph, "next", entry, statement);
  addEdge(graph, "next", statement, returned);
  addEdge(graph, "return", returned, normal);
  return result;
}

describe("logical identifiers", () => {
  it("repeats exact keys and ignores storage-run identity and display metadata", () => {
    const original = linear();
    const repeat = linear();
    expect(original).toEqual(repeat);
    const { file, definition, graph } = original;
    expect(functionId({ ...file, logicRunId: "retry", fileId: "other-storage-row" }, definition)).toBe(definition.id);
    const renamed = { ...definition, name: "renamed" };
    const relabeled = { ...graph.nodes[3], label: "new label" };
    expect(functionId(file, renamed)).toBe(definition.id);
    expect(nodeId(graph.id, relabeled)).toBe(graph.nodes[3].id);
    expect(definition.id).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set([definition.id, graph.id, ...graph.nodes.map(node => node.id), ...graph.edges.map(edge => edge.id)]).size).toBe(10);
  });

  it.each(["repositoryId", "snapshotId", "relativePath", "contentSha256", "extractorVersion", "language", "schemaVersion"] as const)(
    "changes the logical key when %s changes", key => {
      const { file, definition } = fixture();
      expect(functionId({ ...file, [key]: "different" }, definition)).not.toBe(definition.id);
    });

  it("frames ambiguous field concatenations, includes ranges and distinguishes edge roles", () => {
    const { file, definition, graph } = linear();
    expect(functionId({ ...file, repositoryId: "a", snapshotId: "bc" }, definition))
      .not.toBe(functionId({ ...file, repositoryId: "ab", snapshotId: "c" }, definition));
    expect(functionId(file, { ...definition, body: ranges.range(15, 27) })).not.toBe(definition.id);
    expect(functionId(file, { ...definition, body: null })).not.toBe(definition.id);
    expect(nodeId(graph.id, { ...graph.nodes[3], ordinal: 10 })).not.toBe(graph.nodes[3].id);
    expect(edgeId(graph.id, { ...graph.edges[0], kind: "unknown" })).not.toBe(graph.edges[0].id);
    expect(() => functionId({ ...file, relativePath: "\ud800" }, definition)).toThrow("invalid_identity");
  });
});

describe("exact UTF-16 ranges", () => {
  it("maps BOM, surrogate pairs, CRLF, lone CR, LF and final empty lines", () => {
    const index = new LogicSourceIndex("\ufeffé😀\r\nb\rc\n");
    expect(index.position(0)).toEqual({ offset: 0, line: 1, column: 1 });
    expect(index.position(4)).toEqual({ offset: 4, line: 1, column: 5 });
    expect(index.position(6)).toEqual({ offset: 6, line: 2, column: 1 });
    expect(index.position(8)).toEqual({ offset: 8, line: 3, column: 1 });
    expect(index.position(10)).toEqual({ offset: 10, line: 4, column: 1 });
    expect(() => index.position(3)).toThrow("invalid_source_boundary");
    expect(() => index.position(5)).toThrow("invalid_source_boundary");
    expect(index.range(6, 7)).toEqual({
      start: { offset: 6, line: 2, column: 1 }, end: { offset: 7, line: 2, column: 2 },
    });
  });

  it.each([-1, 1.5, NaN, Infinity, 99])("rejects invalid offset %s", offset => {
    expect(() => new LogicSourceIndex("a").position(offset)).toThrow("invalid_source_offset");
  });

  it("rejects reversed ranges, false coordinates and malformed UTF-16", () => {
    const index = new LogicSourceIndex("x");
    expect(() => index.range(1, 0)).toThrow("invalid_source_range");
    expect(() => index.validate({ ...index.range(0, 1), end: { offset: 1, line: 2, column: 1 } })).toThrow("invalid_source_coordinates");
    expect(() => new LogicSourceIndex("\ud800")).toThrow("invalid_or_oversized_source");
    expect(new LogicSourceIndex("").range(0, 0).end).toEqual({ offset: 0, line: 1, column: 1 });
  });
});

describe("standalone file identity boundary", () => {
  it("accepts the exact hash of an empty source and rejects a mismatched hash", () => {
    const file = fixture().file;
    const empty = { ...file, contentSha256: createHash("sha256").update("").digest("hex") };
    expect(() => validateLogicFileIdentity(empty, "")).not.toThrow();
    expect(() => validateLogicFileIdentity(file, "")).toThrow("source_hash_mismatch");
  });

  it.each([["malformed UTF-16", "\ud800"], ["oversized UTF-8", "é".repeat(LOGIC_LIMITS.sourceBytesPerFile / 2 + 1)]])(
    "rejects %s before hashing", (_name, invalid) => {
      expect(() => validateLogicFileIdentity(fixture().file, invalid)).toThrow("invalid_or_oversized_source");
    });

  it("still rejects invalid relative paths, schema versions and unexpected identity properties", () => {
    const { file } = fixture();
    expect(() => validateLogicFileIdentity({ ...file, relativePath: "../f.ts" }, source)).toThrow("invalid_relative_path");
    expect(() => validateLogicFileIdentity({ ...file, schemaVersion: "unknown" }, source)).toThrow("unsupported_version_or_language");
    expect(() => validateLogicFileIdentity({ ...file, extra: true }, source)).toThrow("invalid_shape");
  });
});

describe("graph integrity", () => {
  it("accepts deterministic sequential flow and an empty function body", () => {
    const result = linear();
    expect(validateLogicResult(result, source)).toEqual(result);
    const empty = fixture("function f(){}");
    const { entry, normal } = terminals(empty.graph);
    addEdge(empty.graph, "next", entry, normal);
    expect(validateLogicResult(empty, "function f(){}")).toEqual(empty);
  });

  it("accepts a branching function with explicit normal and exceptional termination", () => {
    const result = fixture();
    const { graph } = result;
    const { entry, normal, exceptional } = terminals(graph, true, true);
    const condition = addNode(graph, "condition", ranges.range(15, 16));
    const thrown = addNode(graph, "throw", ranges.range(15, 19));
    const returned = addNode(graph, "return", ranges.range(20, 27));
    addEdge(graph, "next", entry, condition);
    addEdge(graph, "true", condition, returned);
    addEdge(graph, "false", condition, thrown);
    addEdge(graph, "return", returned, normal);
    addEdge(graph, "throw", thrown, exceptional);
    expect(validateLogicResult(result, source)).toEqual(result);
  });

  it("accepts loop cycles, break and continue, and marks unreachable source", () => {
    const result = fixture();
    const { graph } = result;
    const { entry, normal } = terminals(graph);
    const loop = addNode(graph, "loop_header", ranges.range(15, 16));
    const branch = addNode(graph, "condition", ranges.range(15, 17));
    const continuing = addNode(graph, "continue", ranges.range(16, 17));
    const breaking = addNode(graph, "break", ranges.range(17, 18));
    const unreachable = addNode(graph, "statement", ranges.range(20, 21), false);
    addEdge(graph, "next", entry, loop);
    addEdge(graph, "true", loop, branch);
    addEdge(graph, "false", loop, normal);
    addEdge(graph, "true", branch, continuing);
    addEdge(graph, "false", branch, breaking);
    addEdge(graph, "continue", continuing, loop);
    addEdge(graph, "break", breaking, normal);
    addEdge(graph, "back", unreachable, loop);
    expect(validateLogicResult(result, source)).toEqual(result);
    unreachable.reachable = true;
    expect(() => validateLogicResult(result, source)).toThrow("invalid_reachability");
  });

  it("validates a for-update continue path and rejects continuation into ordinary fallthrough", () => {
    const result = fixture();
    const { graph } = result;
    const { entry, normal } = terminals(graph);
    const loop = addNode(graph, "loop_header", ranges.range(15, 16));
    const update = addNode(graph, "statement", ranges.range(16, 17));
    const continuing = addNode(graph, "continue", ranges.range(18, 19));
    addEdge(graph, "next", entry, loop);
    addEdge(graph, "true", loop, continuing);
    addEdge(graph, "false", loop, normal);
    addEdge(graph, "continue", continuing, update);
    const back = addEdge(graph, "back", update, loop);
    expect(validateLogicResult(result, source)).toEqual(result);
    back.kind = "next";
    back.to = normal.id;
    back.id = edgeId(graph.id, back);
    expect(() => validateLogicResult(result, source)).toThrow("invalid_continue_path");
  });

  it("rejects break control transfer when no loop exists in the graph", () => {
    const result = fixture();
    const { entry, normal } = terminals(result.graph);
    const breaking = addNode(result.graph, "break", ranges.range(15, 16));
    addEdge(result.graph, "next", entry, breaking);
    addEdge(result.graph, "break", breaking, normal);
    expect(() => validateLogicResult(result, source)).toThrow("control_transfer_without_loop");
  });

  it("accepts boundary-stopped partial flow and a graphless unsupported result", () => {
    const result = fixture();
    const { graph } = result;
    const { entry } = terminals(graph, false);
    const statement = addNode(graph, "statement", ranges.range(15, 17));
    const boundary = addNode(graph, "unsupported_boundary", ranges.range(17, 18), true, "unsupported_syntax");
    addEdge(graph, "next", entry, statement);
    addEdge(graph, "unknown", statement, boundary);
    result.coverage = "partial";
    result.reasons = ["unsupported_syntax"];
    expect(validateLogicResult(result, source)).toEqual(result);
    expect(() => validateLogicResult({ ...result, coverage: "complete", reasons: [] }, source)).toThrow("invalid_coverage_boundary");
    expect(validateLogicResult({ ...result, coverage: "unsupported", graph: null }, source).graph).toBeNull();
    addEdge(graph, "next", boundary, graph.nodes[1]);
    expect(() => validateLogicResult(result, source)).toThrow("invalid_terminal_or_branch_flow");
  });

  it("accepts a declaration without body only as an explicit unsupported outcome", () => {
    const result = fixture();
    const definition = { ...result.definition, body: null };
    definition.id = functionId(result.file, definition);
    expect(validateLogicResult({ ...result, definition, coverage: "unsupported", graph: null,
      reasons: ["declaration_without_body"] }, source).graph).toBeNull();
    expect(() => validateLogicResult({ ...result, definition }, source)).toThrow("missing_function_body");
  });

  it.each([
    ["missing exit", (result: ReturnType<typeof linear>) => { result.graph.nodes.splice(2, 1); }],
    ["duplicate node", (result: ReturnType<typeof linear>) => { result.graph.nodes.push(result.graph.nodes[0]); }],
    ["duplicate edge", (result: ReturnType<typeof linear>) => { result.graph.edges.push(result.graph.edges[0]); }],
    ["missing edge endpoint", (result: ReturnType<typeof linear>) => { result.graph.edges[0].to = "0".repeat(64); }],
    ["wrong node id", (result: ReturnType<typeof linear>) => { result.graph.nodes[0].id = "0".repeat(64); }],
    ["synthetic range", (result: ReturnType<typeof linear>) => { result.graph.nodes[0].range = ranges.range(15, 16); }],
    ["range outside body", (result: ReturnType<typeof linear>) => { result.graph.nodes[3].range = ranges.range(0, 1); }],
    ["return fallthrough", (result: ReturnType<typeof linear>) => { addEdge(result.graph, "next", result.graph.nodes[4], result.graph.nodes[1]); }],
    ["edge into entry", (result: ReturnType<typeof linear>) => { addEdge(result.graph, "next", result.graph.nodes[1], result.graph.nodes[0]); }],
    ["false coordinates", (result: ReturnType<typeof linear>) => { result.definition.body.start.line = 99; }],
    ["source hash mismatch", (result: ReturnType<typeof linear>) => { result.file.contentSha256 = "0".repeat(64); }],
    ["invalid path", (result: ReturnType<typeof linear>) => { result.file.relativePath = "../f.ts"; }],
    ["invalid coverage", (result: ReturnType<typeof linear>) => { result.coverage = "partial"; }],
    ["unknown reason", (result: ReturnType<typeof linear>) => { result.reasons = ["invented"]; }],
    ["missing outgoing edge", (result: ReturnType<typeof linear>) => { result.graph.edges.pop(); }],
  ] as const)("rejects %s", (_name, change) => {
    const result = linear();
    change(result);
    expect(() => validateLogicResult(result, source)).toThrow();
  });

  it("allows an explicit infinite loop but rejects a fabricated statement-only cycle", () => {
    const result = fixture();
    const { entry } = terminals(result.graph, false);
    const loop = addNode(result.graph, "loop_header", ranges.range(15, 16));
    addEdge(result.graph, "next", entry, loop);
    addEdge(result.graph, "next", loop, loop);
    expect(validateLogicResult(result, source)).toEqual(result);
    loop.kind = "statement";
    loop.id = nodeId(result.graph.id, loop);
    for (const edge of result.graph.edges) {
      if (edge.ordinal === 1) edge.from = loop.id;
      edge.to = loop.id;
      edge.id = edgeId(result.graph.id, edge);
    }
    expect(() => validateLogicResult(result, source)).toThrow("cycle_without_loop_header");
  });

  it("rejects a missing exit even when remaining identifiers and ordinals are valid", () => {
    const result = fixture();
    const entry = addNode(result.graph, "entry", null);
    const normal = addNode(result.graph, "normal_exit", null);
    addEdge(result.graph, "next", entry, normal);
    expect(() => validateLogicResult(result, source)).toThrow("invalid_entry_or_exit_count");
  });

  it("rejects source nodes supplied out of order", () => {
    const result = linear();
    const last = result.graph.nodes[4];
    last.range = ranges.range(14, 15);
    last.id = nodeId(result.graph.id, last);
    expect(() => validateLogicResult(result, source)).toThrow("invalid_node_source_order");
  });

  it("rejects an unknown edge with fabricated target, even with a valid ID", () => {
    const result = linear();
    const edge = result.graph.edges[1];
    edge.kind = "unknown";
    edge.id = edgeId(result.graph.id, edge);
    expect(() => validateLogicResult(result, source)).toThrow("fabricated_unknown_target");
  });

  it("rejects extra fields, sparse arrays, accessor properties and cyclic shapes", () => {
    const result = linear();
    expect(() => validateLogicResult({ ...result, extra: "unexpected" }, source)).toThrow("invalid_shape");
    const sparse = linear();
    delete sparse.graph.nodes[1];
    expect(() => validateLogicResult(sparse, source)).toThrow("invalid_array");
    const trap = { ...result, get file() { throw new Error("getter executed"); } };
    expect(() => validateLogicResult(trap, source)).toThrow("invalid_shape");
    const cycle = { ...result, graph: result };
    expect(() => validateLogicResult(cycle, source)).toThrow("invalid_shape");
  });

  it("enforces node, edge, source, and serialized UTF-8 byte ceilings", () => {
    const nodes = linear();
    while (nodes.graph.nodes.length <= LOGIC_LIMITS.nodesPerFunction) nodes.graph.nodes.push(nodes.graph.nodes[0]);
    expect(() => validateLogicResult(nodes, source)).toThrow("invalid_array_or_limit");
    const edges = linear();
    while (edges.graph.edges.length <= LOGIC_LIMITS.edgesPerFunction) edges.graph.edges.push(edges.graph.edges[0]);
    expect(() => validateLogicResult(edges, source)).toThrow("invalid_array_or_limit");
    expect(() => new LogicSourceIndex("é".repeat(LOGIC_LIMITS.sourceBytesPerFile / 2 + 1))).toThrow("invalid_or_oversized_source");
    const large = fixture();
    const { entry, normal } = terminals(large.graph);
    let previous = entry;
    for (let i = 0; i < 97; i++) {
      const node = addNode(large.graph, "statement", ranges.range(15, 16));
      node.label = "😀".repeat(128);
      addEdge(large.graph, "next", previous, node);
      previous = node;
    }
    addEdge(large.graph, "next", previous, normal);
    expect(() => validateLogicResult(large, source)).toThrow("result_size_limit");
  });
});

describe("resource accounting", () => {
  const file = { sourceBytes: 256 * 1024, astNodesVisited: 200_000, functions: 25, elapsedMs: 2500 };
  const run = { files: 100, sourceBytes: 5 * 1024 * 1024, astNodesVisited: 2_000_000,
    functions: 500, elapsedMs: 60_000, resultBytes: 2 * 1024 * 1024 };
  it("rejects totals inconsistent with the file count or absent functions", () => {
    expect(() => validateLogicRunUsage({ ...run, files: 1 })).toThrow("inconsistent_resource_usage");
    expect(() => validateLogicRunUsage({ ...run, functions: 0 })).toThrow("inconsistent_resource_usage");
  });
  it("accepts exact file/run limits", () => {
    expect(() => validateLogicFileUsage(file)).not.toThrow();
    expect(() => validateLogicRunUsage(run)).not.toThrow();
  });
  it.each(Object.keys(file) as (keyof typeof file)[])("rejects file %s overflow", key => {
    expect(() => validateLogicFileUsage({ ...file, [key]: file[key] + 1 })).toThrow("resource_limit");
  });
  it.each(Object.keys(run) as (keyof typeof run)[])("rejects run %s overflow", key => {
    expect(() => validateLogicRunUsage({ ...run, [key]: run[key] + 1 })).toThrow("resource_limit");
  });
  it.each([-1, 0.5, NaN, Infinity])("rejects invalid counts %s", value => {
    expect(() => validateLogicRunUsage({ ...run, files: value })).toThrow("resource_limit");
  });
});
