import { describe, expect, it } from "vitest";
import { TypeScriptParser } from "./typescript-parser";
import core from "./typescript-parser-core.cjs";

const parseTypeScriptSource = core.parseSource;

describe("TypeScript Compiler API feasibility adapter", () => {
  it.each([
    ["sample.js", "js", "javascript"],
    ["sample.mjs", "js", "javascript"],
    ["sample.cjs", "js", "javascript"],
    ["sample.jsx", "jsx", "javascript"],
    ["sample.ts", "ts", "typescript"],
    ["sample.mts", "ts", "typescript"],
    ["sample.cts", "ts", "typescript"],
    ["sample.tsx", "tsx", "typescript"],
  ] as const)("maps %s to %s", (fileName, scriptKind, language) => {
    const parsed = parseTypeScriptSource(fileName, "const item = 1;");
    expect(parsed.scriptKind).toBe(scriptKind);
    expect(parsed.language).toBe(language);
  });

  it("recognizes basic declarations and syntactic static, re-export and dynamic imports", () => {
    const result = parseTypeScriptSource("module.ts", [
      'import value from "./value";',
      'export { other } from "./other";',
      'const lazy = import("./lazy");',
      "export function run() {}",
      "class Engine {}",
      "interface Options {}",
      "type Item = string;",
      "enum Mode { Fast }",
      "const local = 1;",
    ].join("\n"));

    expect(result.declarations.map(({ kind, name }) => `${kind}:${name}`)).toEqual([
      "variable:lazy", "function:run", "class:Engine", "interface:Options",
      "type:Item", "enum:Mode", "variable:local",
    ]);
    expect(result.moduleReferences.map(({ kind, specifier }) => `${kind}:${specifier}`)).toEqual([
      "import:./value", "re-export:./other", "dynamic-import:./lazy",
    ]);
  });

  it("uses UTF-16 offsets, one-based line/column values and exclusive ends with Unicode, CRLF and BOM", () => {
    const source = '\uFEFFconst compass = "🧭";\r\nfunction café() {}';
    const result = parseTypeScriptSource("unicode.ts", source);
    const functionDeclaration = result.declarations.find((entry) => entry.name === "café");
    expect(functionDeclaration?.range.start.offset).toBe(source.indexOf("function"));
    expect(functionDeclaration?.range.start.line).toBe(2);
    expect(functionDeclaration?.range.start.column).toBe(1);
    expect(functionDeclaration?.range.end.offset).toBe(source.indexOf("{}") + 2);
    expect(result.diagnostics).toEqual([]);
  });

  it("recovers malformed JavaScript with bounded parser diagnostics", () => {
    const result = parseTypeScriptSource("broken.js", "function ( {\nconst value = ;");
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(result.diagnostics.length).toBeLessThanOrEqual(50);
    expect(result.diagnostics.every((diagnostic) => Number.isInteger(diagnostic.code))).toBe(true);
  });

  it("treats repository text as syntax and never executes it", () => {
    const probe = "__repoCompassParserExecutionProbe__";
    Reflect.deleteProperty(globalThis, probe);
    try {
      parseTypeScriptSource("untrusted.js", `globalThis.${probe} = true;`);
      expect(Reflect.get(globalThis, probe)).toBeUndefined();
    } finally {
      Reflect.deleteProperty(globalThis, probe);
    }
  });

  it("rejects unsupported extensions and source larger than the ingestion byte cap", async () => {
    const parser = new TypeScriptParser();
    await expect(parser.parse({ fileName: "app.vue", sourceText: "<script/>" })).rejects.toMatchObject({ code: "invalid_source" });
    await expect(parser.parse({ fileName: "large.ts", sourceText: "x".repeat(256 * 1024 + 1) })).rejects.toMatchObject({ code: "invalid_source" });
    expect(() => parseTypeScriptSource("large.ts", "x".repeat(256 * 1024 + 1))).toThrow(TypeError);
  });

  it("provides an async adapter backed by the worker-thread client", async () => {
    const parser = new TypeScriptParser();
    try {
      const result = await parser.parse({ fileName: "worker-backed.ts", sourceText: "export const ready = true;" });
      expect(result.declarations[0]?.name).toBe("ready");
    } finally {
      await parser.dispose();
    }
  });

  it("caps AST traversal and output collections for declaration-heavy sources", () => {
    const source = Array.from({ length: 2_000 }, (_, index) => `export const value${index} = ${index};`).join("\n");
    const result = parseTypeScriptSource("many.ts", source);
    expect(result.declarations.length).toBeLessThanOrEqual(200);
    expect(result.declarationsTruncated).toBe(true);
    expect(result.astNodesVisited).toBeLessThanOrEqual(200_000);
  });
});
