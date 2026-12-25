import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LOGIC_LIMITS, LOGIC_SCHEMA_VERSION, type LogicFileIdentity, type LogicFunctionResult, type LogicGraph } from "./contracts";
import { extractJavaLogic, JAVA_LOGIC_EXTRACTOR_VERSION, normalizeJavaCfgResult } from "./java-extractor";
import { parseJavaSyntax, JAVA_SYNTAX_EXTRACTOR_VERSION } from "./java-parser";
import { parseJavaRaw } from "./java-parser-client.cjs";
import { JAVA_LIMITS } from "./java-parser-limits.cjs";
import { LogicSourceIndex } from "./source-ranges";
import { validateLogicResult } from "./validation";

function identity(source: string): LogicFileIdentity {
  return { repositoryId: "repo", snapshotId: "snapshot", logicRunId: "run", fileId: "file", relativePath: "src/A.java",
    language: "java", schemaVersion: LOGIC_SCHEMA_VERSION, extractorVersion: JAVA_LOGIC_EXTRACTOR_VERSION,
    contentSha256: createHash("sha256").update(source).digest("hex") };
}

async function extract(source: string) {
  const result = await extractJavaLogic(identity(source), source);
  for (const fn of result.functions) validateLogicResult(fn, source);
  return result;
}

async function graphOf(body: string): Promise<LogicGraph> {
  const source = `class A { void f(){${body}} }`;
  const result = await extract(source);
  expect(result.reasons).toEqual([]);
  expect(result.functions).toHaveLength(1);
  expect(result.functions[0].coverage).toBe("complete");
  return result.functions[0].graph!;
}

const labels = (graph: LogicGraph) => graph.nodes.map(node => node.label);
const edges = (graph: LogicGraph) => graph.edges.map(edge => [graph.nodes.findIndex(node => node.id === edge.from),
  edge.kind, graph.nodes.findIndex(node => node.id === edge.to)]);
const reachable = (graph: LogicGraph) => graph.nodes.map(node => node.reachable);
const terminals = ["Entry", "Normal exit", "Exceptional exit"];

function exact(source: string, result: LogicFunctionResult) {
  const index = new LogicSourceIndex(source);
  index.validate(result.definition.declaration);
  if (result.definition.body) index.validate(result.definition.body);
  for (const node of result.graph?.nodes ?? []) {
    if (node.range) {
      index.validate(node.range);
      expect(source.slice(node.range.start.offset, node.range.end.offset).startsWith(node.label)).toBe(true);
    } else expect(["entry", "normal_exit", "exceptional_exit"]).toContain(node.kind);
  }
}

describe("bounded Java CFG topology", () => {
  it("discovers constructors, class methods and interface default/static methods with bodyless declarations", async () => {
    const source = "abstract class A { A(){super();} abstract void a(); int f(){return 1;} } " +
      "interface I { void g(); default void d(){return;} static void s(){} private void p(){} }";
    const result = await extract(source);
    expect(result.coverage).toBe("partial");
    expect(result.functions.map(fn => [fn.definition.name, fn.coverage, fn.reasons])).toEqual([
      ["A", "complete", []], ["a", "unsupported", ["declaration_without_body"]], ["f", "complete", []],
      ["g", "unsupported", ["declaration_without_body"]], ["d", "complete", []], ["s", "complete", []],
      ["p", "unsupported", ["unsupported_syntax"]],
    ]);
    expect(labels(result.functions[0].graph!)).toEqual([...terminals, "super();"]);
    expect(edges(result.functions[0].graph!)).toEqual([[0,"next",3],[3,"next",1]]);
    expect(result.functions[1].definition.body).toBeNull();
    expect(result.functions[1].graph).toBeNull();
    expect(edges(result.functions[2].graph!)).toEqual([[0,"next",3],[3,"return",1]]);
    expect(edges(result.functions[4].graph!)).toEqual([[0,"next",3],[3,"return",1]]);
    expect(edges(result.functions[5].graph!)).toEqual([[0,"next",1]]);
    for (const fn of result.functions) exact(source, fn);
  });

  it("models an empty body with separate synthetic exits", async () => {
    const graph = await graphOf("");
    expect(labels(graph)).toEqual(terminals);
    expect(edges(graph)).toEqual([[0,"next",1]]);
    expect(reachable(graph)).toEqual([true,true,false]);
  });

  it("models exact sequential local declarations, expressions and empty statements", async () => {
    const source = "class A { void f(){int x=0; x++; ; g(x);} }";
    const fn = (await extract(source)).functions[0];
    expect(labels(fn.graph!)).toEqual([...terminals,"int x=0;","x++;",";","g(x);"]);
    expect(edges(fn.graph!)).toEqual([[0,"next",3],[3,"next",4],[4,"next",5],[5,"next",6],[6,"next",1]]);
    expect(fn.graph!.nodes[3].range).toEqual(new LogicSourceIndex(source).range(19,27));
    exact(source, fn);
  });

  it("joins both sides of an if/else and an absent else at their continuation", async () => {
    const graph = await graphOf("if(a)x();else y();if(b)z();end();");
    expect(labels(graph)).toEqual([...terminals,"(a)","x();","y();","(b)","z();","end();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[4,"next",6],[5,"next",6],
      [6,"true",7],[6,"false",8],[7,"next",8],[8,"next",1]]);
  });

  it("models nested branches, early void return, explicit throw and unreachable suffix", async () => {
    const graph = await graphOf("if(a){if(b)return;else throw new E();}else return;after();");
    expect(labels(graph)).toEqual([...terminals,"(a)","(b)","return;","throw new E();","return;","after();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",7],[4,"true",5],[4,"false",6],
      [5,"return",1],[6,"throw",2],[7,"return",1],[8,"next",1]]);
    expect(reachable(graph)).toEqual([true,true,true,true,true,true,true,true,false]);
  });

  it("models while lexical break/continue, back and false exits exactly", async () => {
    const graph = await graphOf("while(a){if(b)continue;if(c)break;x();}end();");
    expect(labels(graph)).toEqual([...terminals,"(a)","(b)","continue;","(c)","break;","x();","end();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",9],[4,"true",5],[4,"false",6],
      [5,"continue",3],[6,"true",7],[6,"false",8],[7,"break",9],[8,"back",3],[9,"next",1]]);
  });

  it("models multiple traditional for initializers and updates in order, including continue", async () => {
    const graph = await graphOf("for(i=0,j=0;i<n;i++,j++){if(p)continue;x();}end();");
    expect(labels(graph)).toEqual([...terminals,"i=0","j=0","i<n","i++","j++","(p)","continue;","x();","end();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"next",4],[4,"next",5],[5,"true",8],[5,"false",11],
      [6,"next",7],[7,"back",5],[8,"true",9],[8,"false",10],[9,"continue",6],[10,"next",6],[11,"next",1]]);
  });

  it("models an exact local for declaration and update including continue", async () => {
    const graph = await graphOf("for(int i=0;i<n;i++){continue;}end();");
    expect(labels(graph)).toEqual([...terminals,"int i=0;","i<n","i++","continue;","end();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"next",4],[4,"true",6],[4,"false",7],[5,"back",4],[6,"continue",5],[7,"next",1]]);
  });

  it("models conditionless loops with no invented false exit, and empty loops", async () => {
    const graph = await graphOf("while(a){}for(;;){}end();");
    expect(labels(graph)).toEqual([...terminals,"(a)","for","end();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",3],[3,"false",4],[4,"next",4],[5,"next",1]]);
    expect(reachable(graph)).toEqual([true,false,false,true,true,false]);
    const broken = await graphOf("for(;;){break;}end();");
    expect(edges(broken)).toEqual([[0,"next",3],[3,"next",4],[4,"break",5],[5,"next",1]]);
    const emptyUpdate = await graphOf("for(;a;)continue;end();");
    expect(edges(emptyUpdate)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[4,"continue",3],[5,"next",1]]);
    const emptyStatement = await graphOf("while(a);end();");
    expect(labels(emptyStatement)).toEqual([...terminals,"(a)",";","end();"]);
    expect(edges(emptyStatement)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[4,"back",3],[5,"next",1]]);
  });

  it("does not invent a reachable false path for literal true or a true path for literal false", async () => {
    const loop = await graphOf("while(true){}end();");
    expect(edges(loop)).toEqual([[0,"next",3],[3,"next",3],[4,"next",1]]);
    expect(reachable(loop)).toEqual([true,false,false,true,false]);
    const skipped = await graphOf("for(;false;)x();end();");
    expect(edges(skipped)).toEqual([[0,"next",3],[3,"next",5],[4,"back",3],[5,"next",1]]);
    expect(reachable(skipped)).toEqual([true,true,false,true,false,true]);
    const branch = await graphOf("if(true)return;else x();end();");
    expect(edges(branch)).toEqual([[0,"next",3],[3,"next",4],[4,"return",1],[5,"next",6],[6,"next",1]]);
    expect(reachable(branch)).toEqual([true,true,false,true,true,false,false]);
  });

  it("targets the nearest nested loop for lexical break and continue", async () => {
    const graph = await graphOf("while(a){for(;;){if(b)break;continue;}if(c)continue;break;}end();");
    expect(labels(graph)).toEqual([...terminals,"(a)","for","(b)","break;","continue;","(c)","continue;","break;","end();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",11],[4,"next",5],[5,"true",6],[5,"false",7],
      [6,"break",8],[7,"continue",4],[8,"true",9],[8,"false",10],[9,"continue",3],[10,"break",11],[11,"next",1]]);
  });
});

describe("partial Java graphs and exact evidence", () => {
  it.each([
    ["try{x();}catch(E e){y();}","exception_handling"],
    ["try(R r=open()){x();}","exception_handling"],
    ["try{x();}finally{y();}","exception_handling"],
    ["switch(a){case 1:x();break;}","unsupported_control_transfer"],
    ["for(int n:xs)x();","unsupported_control_transfer"],
    ["do{x();}while(a);","unsupported_control_transfer"],
    ["outer:while(a){break outer;}","unsupported_control_transfer"],
    ["synchronized(lock){x();}","unsupported_control_transfer"],
    ["int n=a?1:2;","unsupported_syntax"],
    ["x=a&&b;","unsupported_syntax"],
    ["if(a||b)x();","unsupported_syntax"],
    ["for(int i=0;a&&b;i++)x();","unsupported_syntax"],
    ["Runnable r=()->{x();};","unsupported_syntax"],
    ["Object r=new Object(){void g(){x();}};","unsupported_syntax"],
    ["int n=switch(a){default->1;};","unsupported_syntax"],
    ["return a?1:2;","unsupported_syntax"],
  ])("stops unmodeled paths at %s", async (statement, reason) => {
    const source = `class A { void f(){before();${statement}after();} }`;
    const result = await extract(source);
    expect(result.functions).toHaveLength(1);
    const fn = result.functions[0];
    expect(fn.coverage).toBe("partial");
    expect(fn.reasons).toEqual([reason]);
    expect(labels(fn.graph!)).toEqual([...terminals,"before();",statement,"after();"]);
    expect(edges(fn.graph!)).toEqual([[0,"next",3],[3,"unknown",4],[5,"next",1]]);
    expect(reachable(fn.graph!)).toEqual([true,false,false,true,true,false]);
    exact(source, fn);
  });

  it("keeps supported sibling paths and stops only the unsupported branch", async () => {
    const source = "class A { void f(){if(a){try{x();}finally{y();}}else b();end();} }";
    const fn = (await extract(source)).functions[0];
    expect(fn.coverage).toBe("partial");
    expect(edges(fn.graph!)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[5,"next",6],[6,"next",1]]);
    expect(reachable(fn.graph!)).toEqual([true,true,false,true,true,true,true]);
  });

  it("reports synchronized methods as graphless because monitor acquisition and release are unmodeled", async () => {
    const result = await extract("class A { synchronized void f(){return;} void g(){} }");
    expect(result.functions[0]).toMatchObject({ coverage:"unsupported", reasons:["unsupported_control_transfer"], graph:null });
    expect(result.functions[1].coverage).toBe("complete");
  });

  it("keeps named nested methods separate and excludes anonymous/lambda bodies", async () => {
    const source = "class A { class B { void b(){x();} } void f(){ class C { void c(){return;} } after(); } " +
      "void g(){Object r=new Object(){void hidden(){throw new E();}}; Runnable q=()->{return;}; end();} }";
    const result = await extract(source);
    expect(result.functions.map(fn => fn.definition.name)).toEqual(["b","f","c","g"]);
    expect(result.functions[1].coverage).toBe("partial");
    expect(result.functions[1].graph!.nodes.some(n => n.kind === "return")).toBe(false);
    expect(result.functions[2].graph!.nodes.some(n => n.kind === "return")).toBe(true);
    expect(result.functions[3].graph!.nodes.some(n => n.kind === "throw" || n.kind === "return")).toBe(false);
    expect(result.functions[3].graph!.nodes.filter(n => n.kind === "unsupported_boundary")).toHaveLength(2);
    expect(result.coverage).toBe("partial");
  });

  it.each(["\n", "\r\n", "\r"])("normalizes BOM and astral source evidence with newline %j", async newline => {
    const source = `\uFEFFclass A {${newline}/*é😀*/ int café(){${newline}return 1;${newline}}${newline}}`;
    const file = identity(source);
    const result = await extractJavaLogic(file, source);
    const syntax = await parseJavaSyntax({ ...file, extractorVersion: JAVA_SYNTAX_EXTRACTOR_VERSION }, source);
    expect(result.reasons).toEqual([]);
    const fn = result.functions[0];
    const syntaxMethod = syntax.declarations.find(item => item.kind === "method")!;
    expect(fn.definition).toMatchObject({ name:"café", declaration:syntaxMethod.range, body:syntaxMethod.body });
    expect(fn.graph!.nodes[3].range!.start.line).toBe(3);
    expect(fn.graph!.nodes[3].range!.start.offset).toBe(source.indexOf("return"));
    exact(source, fn);
  });

  it("preserves the lone-CR line-comment rejection and rejects Java Unicode preprocessing", async () => {
    const source = "class A { // é😀\rvoid f(){}\n}";
    const result = await extract(source);
    expect(result).toMatchObject({ coverage:"unsupported", reasons:["unsupported_syntax"], functions:[] });
    expect(result.diagnostics[0].range).toEqual(new LogicSourceIndex(source).range(source.indexOf("\r"), source.indexOf("\r") + 1));
    const escape = "class A { void f(){String s=\"\\u0061\";} }";
    expect(await extract(escape)).toMatchObject({ coverage:"unsupported", reasons:["unsupported_syntax"], functions:[] });
  });

  it("rejects malformed source and invalid scope before emitting any graph", async () => {
    const malformed = "class A { void f( { return; }";
    const result = await extract(malformed);
    expect(result).toMatchObject({ coverage:"unsupported", reasons:["syntax_error"], functions:[] });
    expect(result.diagnostics.length).toBeGreaterThan(0);
    const source = "class A { void f(){} }";
    await expect(extractJavaLogic({ ...identity(source), language:"typescript" }, source)).rejects.toThrow("unsupported_extractor_input");
    await expect(extractJavaLogic({ ...identity(source), contentSha256:"0".repeat(64) }, source)).rejects.toThrow("source_hash_mismatch");
    await expect(extractJavaLogic({ ...identity(source), extractorVersion:JAVA_SYNTAX_EXTRACTOR_VERSION }, source)).rejects.toThrow("unsupported_extractor_input");
    expect(await extract("class A {\ud800}")).toMatchObject({ reasons:["syntax_error"], functions:[] });
  });

  it("reuses deterministic IDs across storage-run retries and exact snapshot scope", async () => {
    const source = "class A { void f(){for(int i=0;i<n;i++){if(p)continue;x();}return;} }";
    const first = await extract(source);
    const second = await extractJavaLogic({ ...identity(source), logicRunId:"retry", fileId:"other" }, source);
    expect(second.functions[0].definition).toEqual(first.functions[0].definition);
    expect(second.functions[0].graph).toEqual(first.functions[0].graph);
    const different = await extractJavaLogic({ ...identity(source), snapshotId:"other" }, source);
    expect(different.functions[0].definition.id).not.toBe(first.functions[0].definition.id);
  });

  it("binds the validated identity before awaiting the worker", async () => {
    const source = "class A { void f(){} }";
    const file = identity(source);
    const pending = extractJavaLogic(file, source);
    file.snapshotId = "mutated";
    const result = await pending;
    expect(result.functions[0].file.snapshotId).toBe("snapshot");
    expect(result.functions[0].definition.id).toBe((await extract(source)).functions[0].definition.id);
  });

  it("rejects an invalid semantic graph range instead of approximating it", async () => {
    const source = "class A { void f(){String s=\"😀\";} }";
    const raw = await parseJavaRaw(source, { mode:"cfg" }) as { declarations: Array<{ graph: { nodes: Array<{span: number[] | null}> } }> };
    raw.declarations[0].graph.nodes[3].span = [source.indexOf("😀") + 1, source.indexOf("😀") + 2];
    expect(normalizeJavaCfgResult(raw, identity(source), source, 1)).toMatchObject({ reasons:["invalid_source_range"], functions:[] });
    raw.declarations[0].graph.nodes[3].span = [6, 7];
    expect(normalizeJavaCfgResult(raw, identity(source), source, 1)).toMatchObject({ reasons:["invalid_source_range"], functions:[] });
  });

  it("clips labels without splitting surrogate pairs and retains the full exact range", async () => {
    const source = `class A { void f(){x("${"a".repeat(252)}😀tail");} }`;
    const fn = (await extract(source)).functions[0];
    const node = fn.graph!.nodes[3];
    expect(node.label.length).toBeLessThanOrEqual(LOGIC_LIMITS.labelLength);
    expect(node.label.isWellFormed()).toBe(true);
    expect(source.slice(node.range!.start.offset, node.range!.end.offset)).toContain("😀tail");
    exact(source, fn);
  });
});

describe("Java CFG resource and worker boundaries", () => {
  it("keeps worker graph limits aligned with the M11 contracts", () => {
    expect(JAVA_LIMITS).toMatchObject({ nodes:LOGIC_LIMITS.nodesPerFunction, edges:LOGIC_LIMITS.edgesPerFunction });
  });

  it("supports the exact 100-node ceiling and returns graphless on overflow", async () => {
    const source = (count: number) => `class A { void f(){${"x();".repeat(count)}} }`;
    const atLimit = await extract(source(97));
    expect(atLimit.functions[0].graph!.nodes).toHaveLength(100);
    const overflow = await extract(source(98));
    expect(overflow.functions[0]).toMatchObject({ coverage:"unsupported", reasons:["resource_limit"], graph:null });
  });

  it("enforces serialized result bytes even when node count fits", async () => {
    const statement = `x("${"😀".repeat(124)}");`;
    const result = await extract(`class A { void f(){${statement.repeat(97)}} }`);
    expect(result.functions[0]).toMatchObject({ coverage:"unsupported", reasons:["resource_limit"], graph:null });
  });

  it("rejects file-size, function-count, AST/depth overflow with explicit resource outcomes", async () => {
    expect(await extract("é".repeat(LOGIC_LIMITS.sourceBytesPerFile / 2 + 1))).toMatchObject({ reasons:["resource_limit"], functions:[] });
    const many = `class A {${Array.from({length:26},(_,i)=>`void f${i}(){}`).join("")}}`;
    expect(await extract(many)).toMatchObject({ reasons:["resource_limit"], functions:[] });
    const deep = `class A { void f(){${"{".repeat(2000)}x();${"}".repeat(2000)}} }`;
    expect(await extract(deep)).toMatchObject({ reasons:["resource_limit"], functions:[] });
    const wide = `class A { void f(){${"x();".repeat(65_000)}} }`;
    const result = await extract(wide);
    expect(result).toMatchObject({ coverage:"unsupported", functions:[] });
    expect(result.reasons.some(reason => reason === "resource_limit" || reason === "parser_timeout")).toBe(true);
    expect(result.usage.astNodesVisited).toBeLessThanOrEqual(LOGIC_LIMITS.astNodesPerFile);
    if (result.reasons.includes("resource_limit")) expect(result.usage.astNodesVisited).toBe(LOGIC_LIMITS.astNodesPerFile);
  },10_000);

  it("rejects expired and canceled CFG requests and starts a replacement worker", async () => {
    const source = "class A { void f(){x();} }";
    expect(await extractJavaLogic(identity(source), source, {timeoutMs:1})).toMatchObject({ reasons:["parser_timeout"], functions:[] });
    const controller = new AbortController();
    const running = extractJavaLogic(identity(source), source, {signal:controller.signal});
    controller.abort();
    expect(await running).toMatchObject({ reasons:["parser_cancelled"], functions:[] });
    expect(await extract(source)).toMatchObject({ coverage:"complete" });
  });
});
