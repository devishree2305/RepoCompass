import { describe, expect, it } from "vitest";
import core from "./typescript-parser-core.cjs";
import { analyzeSnapshotFiles } from "./repository-analysis";
import { SYNTHETIC_REPOSITORY } from "./fixtures/synthetic-repository";
import { ParserError, type ParserErrorCode, type RepositoryParser } from "./types";

const parser: RepositoryParser = { parse: async ({ fileName, sourceText }) => core.parseSource(fileName, sourceText) };

describe("synthetic repository analysis", () => {
  it("exercises extraction, bounded resolution, graph evidence and coverage together", async () => {
    const input = Object.entries(SYNTHETIC_REPOSITORY).map(([path, content]) => ({ path, content }));
    const result = await analyzeSnapshotFiles(input, parser);
    const index = result.files.find(({ path }) => path === "src/index.ts")!;
    const main = result.files.find(({ path }) => path === "src/lib/main.ts")!;

    expect(result.files).toHaveLength(13);
    expect(result.graph.coverage).toMatchObject({ totalFiles: 13, analyzedFiles: 13, skippedFileCount: 0, processedReferenceCount: 25, skippedReferenceCount: 0, complete: false });
    expect(result.files.filter(({ analysis }) => analysis.diagnostics.length > 0).map(({ path }) => path)).toEqual(["src/malformed.ts"]);
    expect(result.files.reduce((total, file) => total + file.analysis.symbols.length, 0)).toBe(33);
    expect(result.files.reduce((total, file) => total + file.analysis.moduleReferences.length, 0)).toBe(25);
    expect(result.graph.resolutions.reduce<Record<string, number>>((counts, item) => {
      counts[item.status] = (counts[item.status] ?? 0) + 1;
      return counts;
    }, {})).toEqual({ ambiguous: 1, external: 2, internal: 14, local: 3, unresolved: 2, unsupported: 3 });
    expect(result.graph.edges).toHaveLength(9);
    expect(result.graph.cyclicComponents).toEqual([["src/lib/main.ts", "src/lib/util.js"], ["src/self.ts"]]);
    expect(await analyzeSnapshotFiles(input, parser)).toEqual(result);

    expect(index.analysis.symbols.some(({ name, export: exported }) => name === "localCreate" && exported.declarationModifier)).toBe(true);
    expect(index.analysis.moduleReferences.some(({ kind }) => kind === "computed-import")).toBe(true);
    expect(index.analysis.moduleReferences.some(({ kind }) => kind === "import-equals")).toBe(true);
    expect(main.analysis.symbols.map(({ kind }) => kind)).toEqual(expect.arrayContaining(["interface", "type", "enum", "class", "constructor", "method", "function"]));
    expect(main.analysis.symbols.find(({ name }) => name === "arrow")?.kind).toBe("function");

    expect(result.graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: "src/index.ts", to: "src/lib/main.ts" }),
      expect.objectContaining({ from: "src/index.ts", to: "src/lib/indexed/index.tsx" }),
      expect.objectContaining({ from: "src/index.ts", to: "src/side-effect.jsx" }),
      expect.objectContaining({ from: "src/index.ts", to: "src/dynamic.ts" }),
      expect.objectContaining({ from: "src/lib/main.ts", to: "src/lib/util.js" }),
      expect.objectContaining({ from: "src/lib/util.js", to: "src/lib/main.ts" }),
    ]));
    expect(result.graph.cyclicComponents).toContainEqual(["src/lib/main.ts", "src/lib/util.js"]);
    expect(result.graph.cyclicComponents).toContainEqual(["src/self.ts"]);
    expect(result.graph.nodes.find(({ path }) => path === "src/isolated.tsx")).toMatchObject({ incoming: [], outgoing: [] });
    expect(result.graph.resolutions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourcePath: "src/index.ts", specifier: "react", status: "external" }),
      expect.objectContaining({ sourcePath: "src/index.ts", specifier: "node:fs", status: "external" }),
      expect.objectContaining({ sourcePath: "src/index.ts", specifier: "./ambiguous", status: "ambiguous" }),
      expect.objectContaining({ sourcePath: "src/index.ts", specifier: "./casetarget", status: "unresolved" }),
      expect.objectContaining({ sourcePath: "src/index.ts", specifier: "./missing", status: "unresolved" }),
      expect.objectContaining({ sourcePath: "src/escape.ts", specifier: "../../../outside", status: "unsupported", reason: "root_escape" }),
    ]));
    expect(result.graph.nodes.find(({ path }) => path === "src/malformed.ts")?.analysisState).toBe("partial");
    expect(result.graph.coverage.complete).toBe(false);
    expect(result.graph.coverage.incompleteReasons).toContain("unsupported_reference");
    expect(result.graph.coverage.incompleteReasons).toContain("parser_diagnostics");
  });

  it("reports skipped files, invalid paths, byte limits and aggregate coverage explicitly", async () => {
    const input = [
      { path: "src/a.ts", content: "export const a = 1;" },
      { path: "src/b.ts", content: "export const b = 2;" },
      { path: "src/large.ts", content: "x".repeat(30) },
      { path: "../outside.ts", content: "export const unsafe = true;" },
      { path: "README.md", content: "documentation" },
    ];
    const result = await analyzeSnapshotFiles(input, parser, { maxFiles: 3, maxFileBytes: 25, maxAggregateBytes: 20 });
    expect(result.files.map(({ path }) => path)).toEqual(["src/a.ts"]);
    expect(result.graph.coverage.complete).toBe(false);
    expect(result.graph.coverage.skippedFiles).toEqual(expect.arrayContaining([
      { path: "src/b.ts", reason: "analysis_aggregate_size_limit" },
      { path: "src/large.ts", reason: "analysis_file_size_limit" },
      { path: "../outside.ts", reason: "unsafe_path" },
    ]));
    expect(result.graph.coverage.totalFiles).toBe(4);
  });

  it("reports parser failures as skipped files instead of silently dropping them", async () => {
    let call = 0;
    const failing: RepositoryParser = { parse: async () => {
      call += 1;
      if (call === 1) throw new Error("private diagnostic");
      throw new ParserError("private diagnostic" as ParserErrorCode);
    } };
    const result = await analyzeSnapshotFiles([
      { path: "src/fail.ts", content: "const secret = true;" },
      { path: "src/forged.ts", content: "const forged = true;" },
    ], failing);
    expect(result.files).toEqual([]);
    expect(result.graph.coverage).toMatchObject({
      complete: false,
      skippedFiles: [
        { path: "src/fail.ts", reason: "parser_failure" },
        { path: "src/forged.ts", reason: "parser_failure" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("private diagnostic");
  });

  it("accounts for the whole-run AST work limit and does not parse later files", async () => {
    let calls = 0;
    const bounded: RepositoryParser = { parse: async ({ fileName, sourceText }) => {
      calls += 1;
      return { ...core.parseSource(fileName, sourceText), astNodesVisited: 6 };
    } };
    const result = await analyzeSnapshotFiles([
      { path: "src/a.ts", content: "export const a = 1;" },
      { path: "src/b.ts", content: "export const b = 2;" },
      { path: "src/c.ts", content: "export const c = 3;" },
    ], bounded, { maxAstNodes: 10 });
    expect(calls).toBe(2);
    expect(result.files.map((file) => file.path)).toEqual(["src/a.ts"]);
    expect(result.graph.coverage.skippedFiles).toEqual([
      { path: "src/b.ts", reason: "analysis_computation_limit" },
      { path: "src/c.ts", reason: "analysis_computation_limit" },
    ]);
    expect(result.graph.coverage.totalFiles).toBe(3);
  });

  it("stops parsing at whole-run symbol and summary-output limits with explicit skips", async () => {
    let calls = 0;
    const bounded: RepositoryParser = { parse: async ({ fileName, sourceText }) => {
      calls += 1;
      return core.parseSource(fileName, sourceText);
    } };
    const result = await analyzeSnapshotFiles([
      { path: "src/a.ts", content: "export const a = 1;" },
      { path: "src/b.ts", content: "export const b = 2;" },
      { path: "src/c.ts", content: "export const c = 3;" },
    ], bounded, { maxSymbols: 1, maxResultBytes: 1024 });
    expect(calls).toBe(1);
    expect(result.files.map((file) => file.path)).toEqual(["src/a.ts"]);
    expect(result.graph.coverage.skippedFiles).toEqual([
      { path: "src/b.ts", reason: "analysis_symbol_limit" },
      { path: "src/c.ts", reason: "analysis_symbol_limit" },
    ]);
  });
});
