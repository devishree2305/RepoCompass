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

    expect(result.symbols.map(({ kind, name }) => `${kind}:${name}`)).toEqual([
      "variable:lazy", "function:run", "class:Engine", "interface:Options",
      "type:Item", "enum:Mode", "variable:local",
    ]);
    expect(result.moduleReferences.map(({ kind, specifier }) => `${kind}:${specifier}`)).toEqual([
      "import:./value", "re-export:./other", "dynamic-import:./lazy",
    ]);
  });

  it("extracts class members, nested functions, named expressions, arrow variables, destructuring and duplicate overloads", () => {
    const result = parseTypeScriptSource("symbols.ts", [
      "export class Engine {",
      "  constructor() {}",
      "  run() { function nested() {} const callback = () => nested(); }",
      "  get ready() { return true; }",
      "  set ready(value: boolean) {}",
      "  [computedName]() {}",
      "}",
      "const handler = function namedExpression() {};",
      "const { alpha, beta: localBeta, [property]: computedBinding } = source;",
      "function overloaded(value: string): void;",
      "function overloaded(value: unknown) {}",
      "export default function namedDefault() {}",
      "export default function () {}",
      "function local() {} export { local as publicLocal };",
    ].join("\n"));
    const entries = result.symbols.map((symbol) => ({ name: symbol.name, kind: symbol.kind, enclosing: symbol.enclosing?.name }));
    expect(entries).toEqual(expect.arrayContaining([
      { name: "Engine", kind: "class", enclosing: undefined },
      { name: "constructor", kind: "constructor", enclosing: "Engine" },
      { name: "run", kind: "method", enclosing: "Engine" },
      { name: "nested", kind: "function", enclosing: "run" },
      { name: "callback", kind: "function", enclosing: "run" },
      { name: "ready", kind: "method", enclosing: "Engine" },
      { name: "handler", kind: "function", enclosing: undefined },
      { name: "namedExpression", kind: "function", enclosing: "handler" },
      { name: "alpha", kind: "variable", enclosing: undefined },
      { name: "localBeta", kind: "variable", enclosing: undefined },
      { name: "computedBinding", kind: "variable", enclosing: undefined },
      { name: "overloaded", kind: "function", enclosing: undefined },
      { name: "overloaded", kind: "function", enclosing: undefined },
      { name: "namedDefault", kind: "function", enclosing: undefined },
      { name: "local", kind: "function", enclosing: undefined },
    ]));
    expect(result.symbols.filter(({ name }) => name === "overloaded")).toHaveLength(2);
    expect(result.symbols.some(({ name }) => name.toLowerCase().includes("anonymous"))).toBe(false);
    expect(result.symbols.find(({ name }) => name === "Engine")?.export.declarationModifier).toBe(true);
    expect(result.symbols.find(({ name }) => name === "namedDefault")?.export.default).toBe(true);
    expect(result.symbols.find(({ name }) => name === "local")?.export.exportedNames).toEqual(["publicLocal"]);
  });

  it("extracts all supported import forms and explicitly represents nonliteral forms", () => {
    const source = [
      'import defaultValue, { named as local, type Model } from "./module";',
      'import * as namespace from "./namespace";',
      'import "./side-effect";',
      'import type TypeOnly from "./types";',
      'import Legacy = require("./legacy");',
      'import LocalAlias = Existing.Namespace;',
      'export { local as publicName } from "./module";',
      'export type { Model as PublicModel } from "./types";',
      'export * from "./all";',
      'export * as api from "./api";',
      'export { local as localPublic };',
      'const loaded = import("./dynamic");',
      'const loadedWithOptions = import("./dynamic-options", {});',
      'const requiredWithExtraArg = require("./common-extra", false);',
      'const computed = import(moduleName);',
      'const required = require("./common");',
      'const computedRequire = require(moduleName);',
      'type ImportedType = import("./types").Model;',
      'const text = "require(./false-positive)"; // import("./comment")',
      'object.require("./property-call-is-not-commonjs");',
    ].join("\n");
    const result = parseTypeScriptSource("references.ts", source);
    expect(result.moduleReferences.map(({ kind, specifier }) => [kind, specifier])).toEqual([
      ["import", "./module"], ["import", "./namespace"], ["import", "./side-effect"], ["import", "./types"],
      ["import-equals", "./legacy"], ["local-alias", null], ["re-export", "./module"], ["re-export", "./types"],
      ["export-all", "./all"], ["re-export", "./api"], ["local-export", null], ["dynamic-import", "./dynamic"],
      ["dynamic-import", "./dynamic-options"], ["require", "./common-extra"], ["computed-import", null],
      ["require", "./common"], ["nonliteral-require", null], ["import-type", "./types"],
    ]);
    const valueImport = result.moduleReferences[0]!;
    expect(valueImport.bindings).toEqual([
      expect.objectContaining({ kind: "default", imported: "default", local: "defaultValue", typeOnly: false }),
      expect.objectContaining({ kind: "named", imported: "named", local: "local", typeOnly: false }),
      expect.objectContaining({ kind: "named", imported: "Model", local: "Model", typeOnly: true }),
    ]);
    expect(result.moduleReferences.find(({ kind }) => kind === "import-equals")?.bindings).toEqual([
      { kind: "namespace", imported: "*", local: "Legacy", typeOnly: false },
    ]);
    expect(result.moduleReferences.find(({ kind }) => kind === "local-alias")?.bindings).toEqual([
      { kind: "named", local: "LocalAlias", typeOnly: false },
    ]);
    expect(result.moduleReferences.find(({ kind }) => kind === "local-export")?.bindings).toEqual([
      { kind: "named", local: "local", exported: "localPublic", typeOnly: false },
    ]);
    const dynamic = result.moduleReferences.find(({ kind }) => kind === "dynamic-import")!;
    expect(source.slice(dynamic.range.start.offset, dynamic.range.end.offset)).toBe('import("./dynamic")');
    expect(result.diagnostics).toEqual([]);
  });

  it("retains deterministic truncation flags when parser result bounds are reached", () => {
    const longSpecifier = "./" + "a".repeat(300);
    const source = `import("${longSpecifier}");`;
    const first = parseTypeScriptSource("bounded.ts", source);
    expect(first.moduleReferences[0]).toMatchObject({ kind: "dynamic-import", specifier: null, specifierTruncated: true });
    expect(first.boundedValuesTruncated).toBe(true);
    expect(JSON.stringify(first).length).toBeLessThanOrEqual(256 * 1024);
  });

  it("uses UTF-16 offsets, one-based line/column values and exclusive ends with Unicode, CRLF and BOM", () => {
    const source = '\uFEFFconst compass = "🧭";\r\nfunction café() {}';
    const result = parseTypeScriptSource("unicode.ts", source);
    const functionDeclaration = result.symbols.find((entry) => entry.name === "café");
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
      expect(result.symbols[0]?.name).toBe("ready");
    } finally {
      await parser.dispose();
    }
  });

  it("caps AST traversal and output collections for declaration-heavy sources", () => {
    const source = Array.from({ length: 2_000 }, (_, index) => `export const value${index} = ${index};`).join("\n");
    const result = parseTypeScriptSource("many.ts", source);
    expect(result.symbols.length).toBeLessThanOrEqual(300);
    expect(result.symbolsTruncated).toBe(true);
    expect(result.astNodesVisited).toBeLessThanOrEqual(200_000);
  });
});
