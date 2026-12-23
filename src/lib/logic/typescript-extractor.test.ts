import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  LOGIC_LIMITS, LOGIC_SCHEMA_VERSION, type LogicFileIdentity, type LogicFunctionResult, type LogicGraph,
} from "./contracts";
import { LogicSourceIndex } from "./source-ranges";
import { validateLogicResult } from "./validation";
import { extractTypeScriptLogic, TYPESCRIPT_LOGIC_EXTRACTOR_VERSION } from "./typescript-extractor";

function scope(source: string, relativePath = "src/fixture.ts"): LogicFileIdentity {
  return {
    repositoryId: "repo", snapshotId: "snapshot", logicRunId: "run", fileId: "file",
    relativePath, contentSha256: createHash("sha256").update(source).digest("hex"),
    language: /\.jsx?$/.test(relativePath) ? "javascript" : "typescript",
    schemaVersion: LOGIC_SCHEMA_VERSION, extractorVersion: TYPESCRIPT_LOGIC_EXTRACTOR_VERSION,
  };
}

function extract(source: string, relativePath?: string) {
  const result = extractTypeScriptLogic(scope(source, relativePath), source);
  for (const fn of result.functions) expect(validateLogicResult(fn, source)).toEqual(fn);
  return result;
}

function graphOf(source: string): LogicGraph {
  const result = extract(source);
  expect(result.coverage).toBe("complete");
  expect(result.functions).toHaveLength(1);
  expect(result.functions[0].coverage).toBe("complete");
  return result.functions[0].graph!;
}

function edges(graph: LogicGraph) {
  const ordinals = new Map(graph.nodes.map(node => [node.id, node.ordinal]));
  return graph.edges.map(edge => [ordinals.get(edge.from), edge.kind, ordinals.get(edge.to)]);
}

function labels(graph: LogicGraph) {
  return graph.nodes.map(node => node.label);
}

function reachable(graph: LogicGraph) {
  return graph.nodes.map(node => node.reachable);
}

function exactRanges(source: string, result: LogicFunctionResult) {
  const index = new LogicSourceIndex(source);
  const { declaration, body } = result.definition;
  expect(declaration).toEqual(index.range(declaration.start.offset, declaration.end.offset));
  if (body) expect(body).toEqual(index.range(body.start.offset, body.end.offset));
  for (const node of result.graph?.nodes ?? []) {
    if (node.range === null) expect(["entry", "normal_exit", "exceptional_exit"]).toContain(node.kind);
    else {
      expect(node.range).toEqual(index.range(node.range.start.offset, node.range.end.offset));
      const excerpt = source.slice(node.range.start.offset, node.range.end.offset);
      expect(excerpt.startsWith(node.label)).toBe(true);
    }
  }
}

describe("exact structured graphs", () => {
  it("models an empty function with separate synthetic exits", () => {
    const source = "function f(){}";
    const result = extract(source).functions[0];
    expect(result.definition).toMatchObject({
      name: "f", declaration: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 14, line: 1, column: 15 } },
      body: { start: { offset: 12, line: 1, column: 13 }, end: { offset: 14, line: 1, column: 15 } },
    });
    const graph = result.graph!;
    expect(graph.nodes.map(node => [node.kind, node.range, node.reachable])).toEqual([
      ["entry", null, true], ["normal_exit", null, true], ["exceptional_exit", null, false],
    ]);
    expect(edges(graph)).toEqual([[0, "next", 1]]);
    exactRanges(source, result);
  });

  it("models straight-line statements and their exact source spans", () => {
    const source = "function f(){ a(); b(); }";
    const result = extract(source).functions[0];
    const graph = result.graph!;
    expect(labels(graph)).toEqual(["Entry", "Normal exit", "Exceptional exit", "a();", "b();"]);
    expect(graph.nodes.map(node => node.kind)).toEqual(["entry", "normal_exit", "exceptional_exit", "statement", "statement"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"next",4],[4,"next",1]]);
    expect(reachable(graph)).toEqual([true,true,false,true,true]);
    expect(graph.nodes[3].range).toEqual({ start:{offset:14,line:1,column:15}, end:{offset:18,line:1,column:19} });
    expect(graph.nodes[4].range).toEqual({ start:{offset:19,line:1,column:20}, end:{offset:23,line:1,column:24} });
    exactRanges(source, result);
  });

  it("joins ordinary if and else branches at one continuation", () => {
    const graph = graphOf("function f(){if(a)b();else c();d();}");
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[4,"next",6],[5,"next",6],[6,"next",1]]);
  });

  it("joins an if without else directly at its following statement", () => {
    const graph = graphOf("function f(){if(a) b(); c();}");
    expect(labels(graph)).toEqual(["Entry","Normal exit","Exceptional exit","a","b();","c();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[4,"next",5],[5,"next",1]]);
    expect(reachable(graph)).toEqual([true,true,false,true,true,true]);
  });

  it("joins both ordinary branches and keeps early return from falling through", () => {
    const graph = graphOf("function f(){if(a)return 1;else b(); c();}");
    expect(labels(graph)).toEqual(["Entry","Normal exit","Exceptional exit","a","return 1;","b();","c();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[4,"return",1],[5,"next",6],[6,"next",1]]);
    expect(reachable(graph)).toEqual([true,true,false,true,true,true,true]);
  });

  it("models nested if/else, both exits and unreachable code after all branches terminate", () => {
    const graph = graphOf("function f(){if(a){if(b)return 1;else throw e;}else return 2; after();}");
    expect(labels(graph)).toEqual(["Entry","Normal exit","Exceptional exit","a","b","return 1;","throw e;","return 2;","after();"]);
    expect(graph.nodes.map(node => node.kind)).toEqual(["entry","normal_exit","exceptional_exit","condition","condition","return","throw","return","statement"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",7],[4,"true",5],[4,"false",6],
      [5,"return",1],[6,"throw",2],[7,"return",1],[8,"next",1]]);
    expect(reachable(graph)).toEqual([true,true,true,true,true,true,true,true,false]);
  });

  it("keeps explicit throw and unreachable terminal statements separate", () => {
    const graph = graphOf("function f(){throw e; return 2; later();}");
    expect(edges(graph)).toEqual([[0,"next",3],[3,"throw",2],[4,"return",1],[5,"next",1]]);
    expect(reachable(graph)).toEqual([true,false,true,true,false,false]);
  });

  it("handles empty if branches without inventing successor nodes", () => {
    const graph = graphOf("function f(){if(a){}else{}}");
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",1],[3,"false",1]]);
  });

  it("models while loop false exit, back edge, break and condition-targeting continue", () => {
    const graph = graphOf("function f(){while(a){if(b)continue;if(c)break;x();} end();}");
    expect(labels(graph)).toEqual(["Entry","Normal exit","Exceptional exit","a","b","continue;","c","break;","x();","end();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",9],[4,"true",5],[4,"false",6],
      [5,"continue",3],[6,"true",7],[6,"false",8],[7,"break",9],[8,"back",3],[9,"next",1]]);
    expect(reachable(graph)).toEqual([true,true,false,true,true,true,true,true,true,true]);
  });

  it("models empty while and for bodies without a fabricated statement or exit", () => {
    const whileGraph = graphOf("function f(){while(a){} end();}");
    expect(labels(whileGraph)).toEqual(["Entry","Normal exit","Exceptional exit","a","end();"]);
    expect(edges(whileGraph)).toEqual([[0,"next",3],[3,"true",3],[3,"false",4],[4,"next",1]]);
    const forGraph = graphOf("function f(){for(let i=0;i<n;i++){} end();}");
    expect(labels(forGraph)).toEqual(["Entry","Normal exit","Exceptional exit","let i=0","i<n","i++","end();"]);
    expect(edges(forGraph)).toEqual([[0,"next",3],[3,"next",4],[4,"true",5],[4,"false",6],[5,"back",4],[6,"next",1]]);
    expect(reachable(forGraph)).toEqual([true,true,false,true,true,true,true]);
  });

  it("models for initializer, update and continue through the update before the loop header", () => {
    const graph = graphOf("function f(){for(let i=0;i<n;i++){if(p)continue;x();} end();}");
    expect(labels(graph)).toEqual(["Entry","Normal exit","Exceptional exit","let i=0","i<n","i++","p","continue;","x();","end();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"next",4],[4,"true",6],[4,"false",9],[5,"back",4],
      [6,"true",7],[6,"false",8],[7,"continue",5],[8,"next",5],[9,"next",1]]);
  });

  it("targets the condition directly for a for-loop without an update", () => {
    const graph = graphOf("function f(){for(;a;){continue;} after();}");
    expect(labels(graph)).toEqual(["Entry","Normal exit","Exceptional exit","a","continue;","after();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[4,"continue",3],[5,"next",1]]);
  });

  it("uses an unconditional header for for(;;) and leaves via break only", () => {
    const graph = graphOf("function f(){for(;;){break;} after();}");
    expect(labels(graph)).toEqual(["Entry","Normal exit","Exceptional exit","for","break;","after();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"next",4],[4,"break",5],[5,"next",1]]);
    expect(graph.nodes[3].kind).toBe("loop_header");
  });

  it("keeps the normal exit unreachable after an unconditional empty loop", () => {
    const graph = graphOf("function f(){for(;;){} after();}");
    expect(edges(graph)).toEqual([[0,"next",3],[3,"next",3],[4,"next",1]]);
    expect(reachable(graph)).toEqual([true,false,false,true,false]);
  });

  it("uses nearest lexical loop targets in nested loops", () => {
    const graph = graphOf("function f(){while(a){for(;;){if(b)break;continue;} if(c)continue;break;}after();}");
    expect(labels(graph)).toEqual(["Entry","Normal exit","Exceptional exit","a","for","b","break;","continue;","c","continue;","break;","after();"]);
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",11],[4,"next",5],[5,"true",6],[5,"false",7],
      [6,"break",8],[7,"continue",4],[8,"true",9],[8,"false",10],[9,"continue",3],[10,"break",11],[11,"next",1]]);
  });

  it("models expression-bodied arrows as an exact implicit return", () => {
    const source = "const inc = (x: number) => x + 1;";
    const result = extract(source).functions[0];
    expect(result.definition.name).toBe("inc");
    expect(source.slice(result.definition.declaration.start.offset,result.definition.declaration.end.offset)).toBe("(x: number) => x + 1");
    expect(result.graph!.nodes[3]).toMatchObject({kind:"return",label:"x + 1",range:{start:{offset:27},end:{offset:32}}});
    expect(edges(result.graph!)).toEqual([[0,"next",3],[3,"return",1]]);
    exactRanges(source,result);
  });
});

describe("discovery and source evidence", () => {
  it("discovers named functions, variable-bound expressions/arrows, methods and constructors in source order", () => {
    const source = "function outer(){function inner(){throw e;} const a = () => 1; return a();}\n" +
      "const f = (function named(){return 2;}); class C {constructor(){init();} method(){return 3;}}";
    const result = extract(source);
    expect(result.functions.map(fn => fn.definition.name)).toEqual(["outer","inner","a","f","constructor","method"]);
    expect(result.functions.map(fn => fn.coverage)).toEqual(Array(6).fill("complete"));
    expect(result.functions[0].graph!.nodes.map(node=>node.kind)).toEqual(["entry","normal_exit","exceptional_exit","statement","return"]);
    expect(result.functions[0].graph!.nodes.some(node=>node.kind==="throw")).toBe(false);
    expect(result.functions[1].graph!.nodes[3].kind).toBe("throw");
    for (const fn of result.functions) exactRanges(source,fn);
    const starts=result.functions.map(fn=>fn.definition.declaration.start.offset);
    expect(starts).toEqual(starts.slice().sort((a,b)=>a-b));
  });

  it.each(["src/f.js","src/f.jsx","src/f.ts","src/f.tsx"])("supports script kind %s", relativePath => {
    const isJsx=relativePath.endsWith("x");
    const source=isJsx ? "const Component = () => <div />;" : "const f = x => x + 1;";
    const result=extract(source,relativePath);
    expect(result.coverage).toBe("complete");
    expect(result.functions[0].graph!.nodes[3].kind).toBe("return");
    exactRanges(source,result.functions[0]);
  });

  it("reports declaration-only overloads and unsupported function forms", () => {
    const source = "declare function f(x: number): number; interface I { m(): void; } " +
      "const o = { m(){return 1;} }; class C {get x(){return 1;}} const g = function(){return 2;};";
    const result=extract(source);
    expect(result.functions.map(fn=>[fn.definition.name,fn.coverage,fn.reasons])).toEqual([
      ["f","unsupported",["declaration_without_body"]],["m","unsupported",["declaration_without_body"]],
      ["m","unsupported",["unsupported_syntax"]],["x","unsupported",["unsupported_syntax"]],["g","complete",[]],
    ]);
    expect(result.coverage).toBe("partial");
  });

  it("preserves BOM, CRLF, lone CR and Unicode source offsets", () => {
    const source="\ufefffunction café(){\r\n  const x = '😀';\r  return x;\n}";
    const result=extract(source).functions[0];
    expect(result.definition.name).toBe("café");
    expect(result.definition.declaration.start).toEqual({offset:1,line:1,column:2});
    expect(result.graph!.nodes[3].range!.start).toEqual({offset:21,line:2,column:3});
    expect(result.graph!.nodes[4].range!.start.line).toBe(3);
    exactRanges(source,result);
  });

  it("bounds labels without splitting a surrogate pair", () => {
    const source="function f(){x('"+"a".repeat(252)+"😀"+"tail');}";
    const result=extract(source).functions[0];
    expect(result.graph!.nodes[3].label.length).toBeLessThanOrEqual(LOGIC_LIMITS.labelLength);
    expect(result.graph!.nodes[3].label.isWellFormed()).toBe(true);
    expect(result.graph!.nodes[3].range!.end.offset).toBe(source.length-1);
    exactRanges(source,result);
  });

  it("produces identical graphs on repeat and stable keys across storage retry", () => {
    const source="function f(){for(let i=0;i<3;i++){if(i)continue;else x();}return;}";
    const file=scope(source);
    const first=extractTypeScriptLogic(file,source).functions;
    const second=extractTypeScriptLogic(file,source).functions;
    expect(second).toEqual(first);
    const retry=extractTypeScriptLogic({...file,logicRunId:"retry",fileId:"new-file-row"},source).functions[0];
    expect(retry.definition.id).toBe(first[0].definition.id);
    expect(retry.graph).toEqual(first[0].graph);
  });
});

describe("conservative coverage", () => {
  it.each([
    ["try{x();}catch(e){y();}","exception_handling"],
    ["switch(x){case 1: x();break;}","unsupported_control_transfer"],
    ["outer:while(x){break outer;}","unsupported_control_transfer"],
    ["outer:while(x){continue outer;}","unsupported_control_transfer"],
    ["for(const x of xs){x();}","unsupported_control_transfer"],
    ["for(const x in xs){x();}","unsupported_control_transfer"],
    ["do{x();}while(x);","unsupported_control_transfer"],
    ["x && y();","unsupported_syntax"],
    ["x ||= y();","unsupported_syntax"],
    ["x ?? y();","unsupported_syntax"],
    ["let y=x?1:2;","unsupported_syntax"],
    ["x?.y();","unsupported_syntax"],
    ["return x ? 1 : 2;","unsupported_syntax"],
    ["for(let i=0;i<3;i+=x?1:2){continue;}","unsupported_syntax"],
    ["if(x && y) a();","unsupported_syntax"],
    ["x(()=>y());","unsupported_syntax"],
    ["x((()=>y()));","unsupported_syntax"],
    ["(()=>y())();","unsupported_syntax"],
    ["obj[name]();","unsupported_syntax"],
    ["new (function(){})();","unsupported_syntax"],
    ["new C(()=>x());","unsupported_syntax"],
    ["const o = {[a && b](){return 1;}};","unsupported_syntax"],
    ["[x=1]=xs;","unsupported_syntax"],
    ["import('external');","unsupported_syntax"],
  ] as const)("stops uncertain execution at %s", (statement,reason) => {
    const source="function f(){start();"+statement+" after();}";
    const fn=extract(source).functions[0];
    expect(fn.coverage).toBe("partial");
    expect(fn.reasons).toEqual([reason]);
    const graph=fn.graph!;
    expect(graph.nodes[4]).toMatchObject({kind:"unsupported_boundary",reason,reachable:true});
    expect(graph.nodes[5]).toMatchObject({kind:"statement",label:"after();",reachable:false});
    expect(edges(graph)).toEqual([[0,"next",3],[3,"unknown",4],[5,"next",1]]);
    exactRanges(source,fn);
  });

  it("stops recovered newline throw without inventing an exceptional exit or fallthrough", () => {
    const source = "function f(){start();throw\nx;after();}";
    const fn = extract(source).functions[0];
    expect(fn.coverage).toBe("partial");
    expect(fn.reasons).toEqual(["syntax_error"]);
    expect(labels(fn.graph!)).toEqual(["Entry","Normal exit","Exceptional exit","start();","throw","x;","after();"]);
    expect(edges(fn.graph!)).toEqual([[0,"next",3],[3,"unknown",4],[5,"next",6],[6,"next",1]]);
    expect(reachable(fn.graph!)).toEqual([true,false,false,true,true,false,false]);
    exactRanges(source,fn);
  });

  it.each([
    ["using x=make();","exception_handling"],
    ["await using x=make();","async_or_generator"],
    ["for(using x=make();a;b){}","exception_handling"],
    ["const x;","syntax_error"],
    ["let {x};","syntax_error"],
    ["for(const x;a;b){}","syntax_error"],
    ["(function(){})`text`;","unsupported_syntax"],
  ] as const)("stops unmodeled or malformed syntax %s", (statement, reason) => {
    const source = "function f(){start();"+statement+" after();}";
    const fn = extract(source).functions[0];
    expect(fn.coverage).toBe("partial");
    expect(fn.reasons).toEqual([reason]);
    expect(fn.graph!.nodes[4]).toMatchObject({kind:"unsupported_boundary",reason,reachable:true});
    expect(fn.graph!.nodes[5]).toMatchObject({label:"after();",reachable:false});
    expect(edges(fn.graph!)).toEqual([[0,"next",3],[3,"unknown",4],[5,"next",1]]);
    exactRanges(source,fn);
  });

  it("preserves the supported sibling branch when one branch stops uncertain flow", () => {
    const source="function f(){if(a){try{x();}finally{y();}}else b(); end();}";
    const fn=extract(source).functions[0];
    const graph=fn.graph!;
    expect(fn.coverage).toBe("partial");
    expect(edges(graph)).toEqual([[0,"next",3],[3,"true",4],[3,"false",5],[5,"next",6],[6,"next",1]]);
    expect(reachable(graph)).toEqual([true,true,false,true,true,true,true]);
  });

  it.each(["async function f(){await x();}","function* f(){yield x;}","const f=async()=>1;"] as const)(
    "returns graphless scheduling boundaries for %s", source=>{
      const result=extract(source);
      expect(result.coverage).toBe("unsupported");
      expect(result.functions[0]).toMatchObject({coverage:"unsupported",reasons:["async_or_generator"],graph:null});
    });

  it("reports malformed source and an invalid UTF-16 source without recovered graphs", () => {
    const malformed=extract("function f( { return;");
    expect(malformed).toMatchObject({coverage:"unsupported",reasons:["syntax_error"],functions:[]});
    const text="function f(){\ud800}";
    expect(extractTypeScriptLogic(scope(text),text)).toMatchObject({coverage:"unsupported",reasons:["syntax_error"],functions:[]});
  });

  it("rejects a mismatched source hash, script language or extractor version", () => {
    const source="function f(){}";
    expect(()=>extractTypeScriptLogic({...scope(source),contentSha256:"0".repeat(64)},source)).toThrow("source_hash_mismatch");
    expect(()=>extractTypeScriptLogic({...scope(source),language:"java"},source)).toThrow("unsupported_extractor_input");
    expect(()=>extractTypeScriptLogic({...scope(source),extractorVersion:"other"},source)).toThrow("unsupported_extractor_input");
    expect(()=>extractTypeScriptLogic(scope(source,"ts"),source)).toThrow("unsupported_extractor_input");
    expect(()=>extractTypeScriptLogic({...scope("const x=1;"),contentSha256:"0".repeat(64)},"const x=1;")).toThrow("source_hash_mismatch");
  });
});

describe("bounded extraction", () => {
  it("rejects source beyond the 256 KiB ceiling before AST traversal", () => {
    const text="é".repeat(LOGIC_LIMITS.sourceBytesPerFile/2+1);
    const result=extractTypeScriptLogic(scope(text),text);
    expect(result).toMatchObject({coverage:"unsupported",reasons:["resource_limit"],usage:{sourceBytes:0,astNodesVisited:0}});
  });

  it("retains exactly the first 25 functions and reports the omitted suffix", () => {
    const source=Array.from({length:26},(_,i)=>"function f"+i+"(){}").join("\n");
    const result=extract(source);
    expect(result.coverage).toBe("partial");
    expect(result.reasons).toEqual(["resource_limit"]);
    expect(result.functions.map(fn=>fn.definition.name)).toEqual(Array.from({length:25},(_,i)=>"f"+i));
    expect(result.usage.functions).toBe(25);
  });

  it("allows 100 graph nodes and rejects additional allocation without a fabricated graph", () => {
    const allowed=extract("function f(){"+"x();".repeat(97)+"}");
    expect(allowed.functions[0].graph!.nodes).toHaveLength(100);
    const rejected=extract("function f(){"+"x();".repeat(98)+"}");
    expect(rejected.functions[0]).toMatchObject({coverage:"unsupported",reasons:["resource_limit"],graph:null});
  });

  it("enforces serialized UTF-8 size even within the node count limit", () => {
    const source="function f(){" + ("x('"+"😀".repeat(124)+"');").repeat(97) + "}";
    const result=extract(source);
    expect(result.functions[0]).toMatchObject({coverage:"unsupported",reasons:["resource_limit"],graph:null});
  });

  it("bounds traversal on a wide adversarial AST", () => {
    const source="function f(){}"+"a;".repeat(110_000);
    const result=extractTypeScriptLogic(scope(source),source);
    expect(result.coverage).not.toBe("complete");
    expect(result.reasons.some(reason=>reason==="resource_limit"||reason==="parser_timeout")).toBe(true);
    expect(result.usage.astNodesVisited).toBeLessThanOrEqual(LOGIC_LIMITS.astNodesPerFile);
    if (result.reasons.includes("resource_limit")) expect(result.usage.astNodesVisited).toBe(LOGIC_LIMITS.astNodesPerFile);
  },10_000);

  it("fails safely when deeply nested source stresses the synchronous parser", () => {
    const source="function f(){return "+"(".repeat(10_000)+"1"+")".repeat(10_000)+";}";
    const result=extractTypeScriptLogic(scope(source),source);
    expect(result.coverage).not.toBe("complete");
    expect(result.reasons.some(reason=>["parser_failure","parser_timeout","resource_limit"].includes(reason))).toBe(true);
    expect(result.usage.astNodesVisited).toBeLessThanOrEqual(LOGIC_LIMITS.astNodesPerFile);
  });

  it("rejects adversarial structured nesting before recursion can exhaust the stack", () => {
    const source="function f(){"+"{".repeat(150)+"x();"+"}".repeat(150)+"}";
    const result=extract(source);
    expect(result.functions[0]).toMatchObject({coverage:"unsupported",reasons:["resource_limit"],graph:null});
  });

  it("honors a cooperative deadline before calling the synchronous parser", () => {
    const now=vi.spyOn(performance,"now").mockReturnValueOnce(0).mockReturnValue(LOGIC_LIMITS.elapsedMsPerFile+1);
    try {
      const source="function f(){}";
      const result=extractTypeScriptLogic(scope(source),source);
      expect(result).toMatchObject({coverage:"unsupported",reasons:["parser_timeout"],usage:{astNodesVisited:0,functions:0}});
    } finally { now.mockRestore(); }
  });
});
