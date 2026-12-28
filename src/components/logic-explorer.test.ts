import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { LogicGraphCanvas } from "./logic-explorer";
import { layoutLogicGraph, readLogic, sourceSelection, supportsLogicFile } from "../lib/client/logic-explorer";
import type { LogicGraph, LogicNode } from "../lib/logic/contracts";
import { extractTypeScriptLogic } from "../lib/logic/typescript-extractor";
import { extractJavaLogic } from "../lib/logic/java-extractor";
import { logicVersions } from "../lib/logic/persistence-validation";

const range = { start: { offset: 2, line: 1, column: 3 }, end: { offset: 6, line: 1, column: 7 } };
const nodes: LogicNode[] = [
  { id: "entry", ordinal: 0, kind: "entry", range: null, label: "Entry", reachable: true, reason: null },
  { id: "loop", ordinal: 1, kind: "loop_header", range, label: "while (valid)", reachable: true, reason: null },
  { id: "body", ordinal: 2, kind: "statement", range, label: "<unsafe>", reachable: true, reason: null },
  { id: "exit", ordinal: 3, kind: "normal_exit", range: null, label: "Exit", reachable: true, reason: null },
];
const graph: LogicGraph = { id: "graph", nodes, edges: [
  { id: "a", ordinal: 0, from: "entry", to: "loop", kind: "next" },
  { id: "b", ordinal: 1, from: "loop", to: "body", kind: "true" },
  { id: "c", ordinal: 2, from: "body", to: "loop", kind: "back" },
  { id: "d", ordinal: 3, from: "loop", to: "exit", kind: "false" },
] };

describe("Logic Explorer", () => {
  it("lays out the same published nodes and labeled loop edges deterministically", () => {
    const layout = layoutLogicGraph(graph);
    expect(layout).toEqual(layoutLogicGraph({ ...graph, nodes: [...nodes].reverse(), edges: [...graph.edges].reverse() }));
    expect(layout.nodes).toHaveLength(4);
    expect(layout.edges.map(edge => edge.kind)).toEqual(["next", "true", "back", "false"]);
    expect(layout.edges.every(edge => edge.points.length > 1)).toBe(true);
  });
  it("renders accessible node controls, labels and escaped source evidence", () => {
    const html = renderToStaticMarkup(createElement(LogicGraphCanvas, { graph, onRange: vi.fn() }));
    expect(html).toContain("logic-node-loop_header");
    expect(html).toContain("back</text>");
    expect(html).toContain("false</text>");
    expect(html).toContain("&lt;unsafe&gt;");
    expect(html).toContain("aria-pressed=\"false\"");
    expect(html).toContain("Control flow relationships");
    expect(html).toContain("true → &lt;unsafe&gt;; false → Exit");
    expect(html).toContain("back → while (valid)");
    expect(html).toContain("aria-describedby");
  });
  it("uses normalized source extensions for JavaScript, TypeScript and Java eligibility", () => {
    for (const extension of [".JS", ".jsx", ".TS", ".tsx", ".JAVA"]) expect(supportsLogicFile({ extension, fileType: "source" })).toBe(true);
    expect(supportsLogicFile({ extension: ".java", fileType: "other" })).toBe(false);
    expect(supportsLogicFile({ extension: ".py", fileType: "source" })).toBe(false);
  });
  it("rejects an invalid endpoint and rendering overflow", () => {
    expect(() => layoutLogicGraph({ ...graph, edges: [{ ...graph.edges[0], to: "missing" }] })).toThrow();
    expect(() => layoutLogicGraph({ ...graph, nodes: Array.from({ length: 101 }, (_, i) => ({ ...nodes[0], id: `${i}` })) })).toThrow();
  });
  it("uses exact UTF-16 ranges without approximating missing or invalid source", () => {
    expect(sourceSelection(range, "😀code")).toEqual({ start: 2, end: 6 });
    expect(sourceSelection(range, "short")).toBeNull();
    expect(sourceSelection(null, "source")).toBeNull();
  });
  it("binds all file requests to the selected snapshot, run, file and cursor", async () => {
    const scope = { repositoryId: "repo", snapshotId: "snapshot", runId: "run", fileId: "file" };
    const fetcher = vi.fn(async () => Response.json(scope));
    await expect(readLogic(scope, "/functions", new AbortController().signal, "cursor", fetcher)).resolves.toEqual(scope);
    expect(fetcher).toHaveBeenCalledWith("/api/repositories/repo/logic/functions?snapshotId=snapshot&runId=run&fileId=file&limit=12&cursor=cursor", expect.objectContaining({ cache: "no-store" }));
    await expect(readLogic({ ...scope, snapshotId: "different" }, "/functions", new AbortController().signal, undefined, fetcher)).rejects.toThrow("scope mismatch");
  });
  it("reports unpublished and unavailable results explicitly", async () => {
    const scope = { repositoryId: "repo", snapshotId: "snapshot" };
    await expect(readLogic(scope, "", new AbortController().signal, undefined, vi.fn(async () => new Response(null, { status: 404 })))).rejects.toThrow("No published result");
    await expect(readLogic(scope, "", new AbortController().signal, undefined, vi.fn(async () => new Response(null, { status: 503 })))).rejects.toThrow("disabled");
  });
  it.each(["javascript", "typescript", "java"] as const)("renders actual extracted %s loop CFG and exact source ranges", async language => {
    const source = language === "java" ? "class A { int f(int n){while(n>0){n--;} return n;} }" : "function f(n){while(n>0){n--;} return n;}";
    const versions = logicVersions("java");
    const identity = { repositoryId: "repo", snapshotId: "snap", fileId: "file", logicRunId: "run", relativePath: language === "java" ? "A.java" : language === "typescript" ? "a.ts" : "a.js", language, schemaVersion: "1" as const,
      extractorVersion: language === "java" ? versions.javaCfgExtractorVersion! : versions.typescriptExtractorVersion, contentSha256: createHash("sha256").update(source).digest("hex") };
    const result = language === "java" ? await extractJavaLogic(identity, source) : extractTypeScriptLogic(identity, source);
    const cfg = result.functions[0].graph!;
    expect(cfg).not.toBeNull();
    expect(cfg.edges.some(edge => edge.kind === "back")).toBe(true);
    const html = renderToStaticMarkup(createElement(LogicGraphCanvas, { graph: cfg, onRange: vi.fn() }));
    expect(html).toContain("logic-node-loop_header");
    const loop = cfg.nodes.find(node => node.kind === "loop_header")!;
    expect(sourceSelection(loop.range, source)).not.toBeNull();
  });
});
