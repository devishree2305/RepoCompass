import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { LOGIC_LIMITS, LOGIC_SCHEMA_VERSION, type LogicFileIdentity } from "./contracts";
import { LogicSourceIndex } from "./source-ranges";
import { extractJavaTree, parseJava } from "./java-parser-core.cjs";
import { JAVA_ABI, JAVA_LIMITS } from "./java-parser-limits.cjs";
import { parseJavaRaw } from "./java-parser-client.cjs";
import { JAVA_SYNTAX_EXTRACTOR_VERSION, normalizeJavaSyntaxResult, parseJavaSyntax } from "./java-parser";

function identity(source: string): LogicFileIdentity {
  return { repositoryId: "repo", snapshotId: "snapshot", logicRunId: "run", fileId: "file", relativePath: "src/A.java",
    language: "java", schemaVersion: LOGIC_SCHEMA_VERSION, extractorVersion: JAVA_SYNTAX_EXTRACTOR_VERSION,
    contentSha256: createHash("sha256").update(source).digest("hex") };
}

const slice = (source: string, span: { start: { offset: number }; end: { offset: number } }) =>
  source.slice(span.start.offset, span.end.offset);

describe("Java syntax adapter (real worker)", () => {
  it("discovers source-backed package, imports, classes, interfaces, constructors, methods, parameters and annotations", async () => {
    const source = "package demo; import static a.B.*; interface I { int f(int n); } " +
      "@Mark class A implements I { @Mark A(){} @Mark public int f(@Mark int n, String... values){return n;} }";
    const result = await parseJavaSyntax(identity(source), source);
    expect(result.reason).toBeNull();
    expect(result.declarations.map(item => [item.kind, slice(source, item.nameRange)])).toEqual([
      ["package", "demo"], ["import", "a.B"], ["interface", "I"], ["method", "f"], ["parameter", "n"],
      ["class", "A"], ["annotation", "Mark"], ["constructor", "A"], ["annotation", "Mark"],
      ["method", "f"], ["annotation", "Mark"], ["parameter", "n"], ["annotation", "Mark"], ["parameter", "values"],
    ]);
    const functions = result.declarations.filter(item => item.definition);
    expect(functions[0].definition?.body).toBeNull();
    expect(slice(source, functions[0].signature!)).toBe("int f(int n);");
    expect(slice(source, functions[1].body!)).toBe("{}");
    expect(slice(source, functions[2].parameters!)).toBe("(@Mark int n, String... values)");
    expect(slice(source, functions[2].signature!)).toBe("@Mark public int f(@Mark int n, String... values)");
    expect(slice(source, functions[2].body!)).toBe("{return n;}");
    expect(result.usage.functions).toBe(3);
    expect(JAVA_ABI).toBe(14);
  });

  it("uses stable method IDs across extraction, storage-run retries and exact scope", async () => {
    const source = "class A { int f(){return 1;} int f(int n){return n;} }";
    const first = await parseJavaSyntax(identity(source), source);
    const second = await parseJavaSyntax({ ...identity(source), fileId: "retry-file", logicRunId: "retry" }, source);
    expect(first.declarations).toEqual(second.declarations);
    const ids = first.declarations.flatMap(x => x.definition ? [x.definition.id] : []);
    expect(new Set(ids).size).toBe(2);
    const different = await parseJavaSyntax({ ...identity(source), snapshotId: "elsewhere" }, source);
    expect(different.declarations.filter(x => x.definition).map(x => x.definition?.id)).not.toEqual(ids);
  });

  it("binds validated syntax identity before awaiting the worker", async () => {
    const source = "class A { int f(){return 1;} }";
    const file = identity(source);
    const pending = parseJavaSyntax(file, source);
    file.snapshotId = "mutated";
    file.extractorVersion = "mutated";
    const result = await pending;
    const expected = await parseJavaSyntax(identity(source), source);
    expect(result.reason).toBeNull();
    expect(result.declarations).toEqual(expected.declarations);
  });

  it.each(["\n", "\r\n", "\r"])("retains exact BOM, Unicode and newline %j ranges", async newline => {
    // A line comment is deliberately used only for LF and CRLF; Java line terminators differ from LogicSourceIndex.
    const comment = newline.includes("\n") ? "// é😀" : "/* é😀 */";
    const source = "\uFEFF" + comment + newline + "class A {" + newline + " String s=\"é😀\"; int café(){return 1;}" + newline + "}";
    const result = await parseJavaSyntax(identity(source), source);
    expect(result.reason).toBeNull();
    const method = result.declarations.find(item => item.kind === "method")!;
    expect(slice(source, method.nameRange)).toBe("café");
    expect(slice(source, method.body!)).toBe("{return 1;}");
    const index = new LogicSourceIndex(source);
    expect(method.range.start).toEqual(index.position(source.indexOf("int café")));
    expect(method.range.start.line).toBe(3);
    for (const declaration of result.declarations) {
      for (const range of [declaration.range, declaration.nameRange, declaration.body, declaration.parameters, declaration.signature]) {
        if (range) index.validate(range);
      }
    }
  });

  it("maps a Unicode line separator inside trivia using LogicSourceIndex", async () => {
    const source = "class A { /*é😀\u2028*/ int f(){return 1;} }";
    const result = await parseJavaSyntax(identity(source), source);
    expect(result.reason).toBeNull();
    const method = result.declarations.find(item => item.kind === "method")!;
    expect(method.range.start.line).toBe(2);
    expect(method.range.start).toEqual(new LogicSourceIndex(source).position(source.indexOf("int f")));
  });

  it("rejects lone CR in line comments that could hide Java declarations, preserving the original range", async () => {
    const source = "class A { // é😀\rvoid f(){}\n}";
    const result = await parseJavaSyntax(identity(source), source);
    expect(result).toMatchObject({ coverage: "unsupported", reason: "unsupported_syntax", declarations: [] });
    expect(result.diagnostics).toEqual([{ code: "unsupported_syntax",
      range: new LogicSourceIndex(source).range(source.indexOf("\r"), source.indexOf("\r") + 1) }]);
  });

  it("returns bounded source-backed missing/error diagnostics instead of recovered declarations", async () => {
    const source = "class A { int f( { return 1; }";
    const result = await parseJavaSyntax(identity(source), source);
    expect(result.reason).toBe("syntax_error");
    expect(result.declarations).toEqual([]);
    expect(result.diagnostics.length).toBeGreaterThan(0);
    for (const diagnostic of result.diagnostics) new LogicSourceIndex(source).validate(diagnostic.range);
  });

  it.each(["record A(int n) {}", "enum A { B }", "class A { Runnable r = () -> {}; }", "class A { String x=\"\\u0061\"; }"])(
    "makes unsupported syntax explicit: %s", async source => {
      const result = await parseJavaSyntax(identity(source), source);
      expect(result).toMatchObject({ reason: "unsupported_syntax", declarations: [], coverage: "unsupported" });
      expect(result.diagnostics).toHaveLength(1);
    });

  it("rejects invalid UTF-16, oversized sources, wrong language and hash before parsing", async () => {
    const oversized = "é".repeat(LOGIC_LIMITS.sourceBytesPerFile / 2 + 1);
    expect(await parseJavaSyntax(identity(oversized), oversized)).toMatchObject({ reason: "resource_limit", usage: { sourceBytes: 0 } });
    const malformed = "class A {\ud800}";
    expect(await parseJavaSyntax(identity(malformed), malformed)).toMatchObject({ reason: "syntax_error", declarations: [] });
    const source = "class A{}";
    await expect(parseJavaSyntax({ ...identity(source), contentSha256: "0".repeat(64) }, source)).rejects.toThrow("source_hash_mismatch");
    await expect(parseJavaSyntax({ ...identity(source), language: "typescript" }, source)).rejects.toThrow("unsupported_extractor_input");
  });

  it("enforces function and structured-depth limits with no partial claims", async () => {
    const wide = "class A {" + Array.from({ length: 26 }, (_, i) => `int f${i}(){return 1;}`).join("") + "}";
    expect(await parseJavaSyntax(identity(wide), wide)).toMatchObject({ reason: "resource_limit", declarations: [] });
    const deep = "class A { void f(){" + "{".repeat(2000) + "x();" + "}".repeat(2000) + "}}";
    expect(await parseJavaSyntax(identity(deep), deep)).toMatchObject({ reason: "resource_limit", declarations: [] });
  });

  it("enforces the AST visit ceiling and bounded evidence output", async () => {
    const wide = "class A { void f(){" + "x();".repeat(65_000) + "}}";
    const bounded = await parseJavaSyntax(identity(wide), wide);
    expect(bounded.declarations).toEqual([]);
    expect(["resource_limit", "parser_timeout"]).toContain(bounded.reason);
    if (bounded.reason === "resource_limit") expect(bounded.usage.astNodesVisited).toBe(200_000);
    else {
      // Under concurrent test load the parent deadline can win before the cursor limit.
      // Exercise the same bounded core independently to retain an exact visit-cap assertion.
      expect(await parseJava(wide)).toMatchObject({ reason: "resource_limit", declarations: [], astNodesVisited: 200_000 });
    }
    const many = "class A {" + "@A int n;".repeat(600) + "}";
    expect(await parseJavaSyntax(identity(many), many)).toMatchObject({ reason: "resource_limit", declarations: [] });
  }, 10_000);

  it("bounds worker deadlines and concurrency, terminates and replaces workers after cancellation", async () => {
    const source = "class A { int f(){return 1;} }";
    const timed = await parseJavaSyntax(identity(source), source, { timeoutMs: 1 });
    expect(timed).toMatchObject({ reason: "parser_timeout", declarations: [] });
    const controller = new AbortController();
    const running = parseJavaRaw(source, { signal: controller.signal });
    expect(await parseJavaRaw(source)).toMatchObject({ reason: "parser_busy" });
    controller.abort();
    expect(await running).toMatchObject({ reason: "parser_cancelled", declarations: [] });
    expect(await parseJavaSyntax(identity(source), source)).toMatchObject({ reason: null, coverage: "complete" });
  });
});

describe("Java worker trust and cleanup", () => {
  it("keeps worker constants aligned with M11 ceilings", () => {
    expect(JAVA_LIMITS).toMatchObject({ sourceBytes: LOGIC_LIMITS.sourceBytesPerFile, astNodes: LOGIC_LIMITS.astNodesPerFile,
      functions: LOGIC_LIMITS.functionsPerFile, resultBytes: LOGIC_LIMITS.responseBytesPerFunction, timeoutMs: LOGIC_LIMITS.elapsedMsPerFile });
  });

  it("rejects invalid semantic coordinates without shifting CRLF or astral boundaries", () => {
    const source = "class A { // 😀\r\n }";
    for (const invalid of [source.indexOf("😀") + 1, source.indexOf("\n")]) {
      const raw = { reason: null, diagnostics: [], astNodesVisited: 1, declarations: [
        { kind: "class", span: [0, source.length], name: [invalid, invalid + 1], body: [8, source.length], parameters: null },
      ] };
      expect(normalizeJavaSyntaxResult(raw, identity(source), source, 1)).toMatchObject({ reason: "invalid_source_range", declarations: [] });
    }
  });

  it("rejects malformed worker shapes and inconsistent declarations", () => {
    const source = "class A{}";
    expect(normalizeJavaSyntaxResult({ reason: null }, identity(source), source, 1)).toMatchObject({ reason: "parser_failure" });
    const raw = { reason: null, diagnostics: [], astNodesVisited: 1, declarations: [
      { kind: "class", span: [0, 9], name: [6, 7], body: null, parameters: null },
    ] };
    expect(normalizeJavaSyntaxResult(raw, identity(source), source, 1)).toMatchObject({ reason: "invalid_source_range" });
  });

  it("deletes a cursor when required range validation fails", () => {
    const source = "class A{}";
    const node = { type: "class_declaration", childForFieldName: () => ({ startIndex: 0, endIndex: 99, text: "A" }) };
    const cursor = { currentNode: node, delete: vi.fn() };
    const tree = { rootNode: { hasError: false }, walk: () => cursor };
    expect(extractJavaTree(tree, source)).toMatchObject({ reason: "invalid_source_range", declarations: [] });
    expect(cursor.delete).toHaveBeenCalledOnce();
  });

  it("cooperatively cancels an initialized parser and allows another parse", async () => {
    let calls = 0;
    const source = "class A { void f(){" + "x();".repeat(65_000) + "}}";
    const result = await parseJava(source, () => ++calls >= 3 ? "parser_cancelled" : null);
    expect(result).toMatchObject({ reason: "parser_cancelled", declarations: [] });
    expect(await parseJava("class A{}")).toMatchObject({ reason: null });
  }, 10_000);
});
