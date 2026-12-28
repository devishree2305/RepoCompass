"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Traced Node worker asset. */

const { createHash } = require("node:crypto");
const { readFileSync, statSync } = require("node:fs");
const { join, resolve } = require("node:path");

const { JAVA_LIMITS, JAVA_ABI } = require("./java-parser-limits.cjs");
const { springRecords } = require("./java-spring-core.cjs");
const root = resolve(__dirname, "../../..");
const ASSETS = Object.freeze({
  runtime: ["web-tree-sitter", "web-tree-sitter.wasm", 212756,
    "b64cf74c14a04c90fd4fc8a343632fd25a29ef9d91ae0ada0fe3eaf80cdcd658"],
  grammar: ["tree-sitter-java", "tree-sitter-java.wasm", 414641,
    "4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4"],
});

class Stop extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

function trustedAsset([pkg, name, size, hash]) {
  const asset = join(root, "node_modules", pkg, name);
  if (statSync(asset).size !== size) throw new Stop("parser_unavailable");
  const bytes = readFileSync(asset);
  if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== hash) {
    throw new Stop("parser_unavailable");
  }
  return bytes;
}

const types = new Map([
  ["package_declaration", "package"], ["import_declaration", "import"],
  ["class_declaration", "class"], ["interface_declaration", "interface"],
  ["method_declaration", "method"], ["constructor_declaration", "constructor"],
  ["formal_parameter", "parameter"], ["spread_parameter", "parameter"],
  ["annotation", "annotation"], ["marker_annotation", "annotation"],
]);
const unsupported = new Set(["enum_declaration", "record_declaration", "annotation_type_declaration",
  "compact_constructor_declaration", "lambda_expression", "module_declaration", "receiver_parameter"]);

function reasonResult(reason, visited = 0, diagnostics = []) {
  return { reason, declarations: [], diagnostics, astNodesVisited: visited };
}

function sourceSpan(node, source, allowEmpty = false) {
  const start = node.startIndex;
  const end = node.endIndex;
  const boundary = offset => {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > source.length) return false;
    const before = source.charCodeAt(offset - 1);
    const after = source.charCodeAt(offset);
    return !(before === 13 && after === 10) &&
      !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
  };
  if (!boundary(start) || !boundary(end) || end < start || (!allowEmpty && end === start)) {
    throw new Stop("invalid_source_range");
  }
  // Tree-sitter's public string API exposes UTF-16 offsets. Verify the original slice.
  if (node.text !== source.slice(start, end)) throw new Stop("invalid_source_range");
  return [start, end];
}

const trivia = node => node.type === "line_comment" || node.type === "block_comment";

/** Builds only bounded source spans and ordinal transitions while the tree is owned by the worker. */
class JavaFunctionGraph {
  constructor(source, check) {
    this.source = source;
    this.check = check;
    this.nodes = [];
    this.edges = [];
    this.reasons = new Set();
    this.entry = this.add("entry", null);
    this.normalExit = this.add("normal_exit", null);
    this.exceptionalExit = this.add("exceptional_exit", null);
  }

  add(kind, span, reason = null) {
    this.check();
    if (this.nodes.length >= JAVA_LIMITS.nodes) throw new Stop("resource_limit");
    const node = { kind, span, reason };
    this.nodes.push(node);
    return node;
  }

  sourceNode(kind, ast, reason = null) {
    return this.add(kind, sourceSpan(ast, this.source), reason);
  }

  connect(from, to, kind) {
    this.check();
    if (this.edges.length >= JAVA_LIMITS.edges) throw new Stop("resource_limit");
    this.edges.push({ from, to, kind });
  }

  flow(from, destination) {
    this.connect(from, destination.node, destination.node.kind === "unsupported_boundary" ? "unknown" : destination.kind);
  }

  field(ast, name, depth) {
    this.check(depth);
    return ast.childForFieldName(name);
  }

  boundary(ast, reason = "unsupported_syntax") {
    this.reasons.add(reason);
    return { node: this.sourceNode("unsupported_boundary", ast, reason), kind: "next" };
  }

  // Recognize only literal booleans (possibly parenthesized), without evaluating expressions.
  literalBoolean(ast, depth) {
    let current = ast;
    while (current.type === "parenthesized_expression") {
      let expression = null;
      for (let i = 0; i < current.namedChildCount; i++) {
        this.check(depth);
        const child = current.namedChild(i);
        if (trivia(child)) continue;
        if (expression) return null;
        expression = child;
      }
      if (!expression) return null;
      current = expression;
    }
    return current.type === "true" ? true : current.type === "false" ? false : null;
  }

  // Expressions are opaque except for syntactic constructs whose nested execution/branching
  // would invalidate a single ordinary step. Do not traverse their callable bodies.
  expressionBoundary(ast, depth) {
    const cursor = ast.walk();
    let level = 0;
    try {
      for (;;) {
        this.check(depth + level);
        const node = cursor.currentNode;
        if (["lambda_expression", "ternary_expression", "switch_expression", "class_body", "method_reference"].includes(node.type)) {
          return "unsupported_syntax";
        }
        if (node.type === "binary_expression") {
          const operator = this.field(node, "operator", depth + level);
          if (operator?.type === "&&" || operator?.type === "||") return "unsupported_syntax";
        }
        if (cursor.gotoFirstChild()) { level++; continue; }
        while (!cursor.gotoNextSibling()) {
          if (!cursor.gotoParent()) return null;
          level--;
        }
      }
    } finally { cursor.delete(); }
  }

  sequence(block, next, loop, depth) {
    let head = next;
    // Iterate from the lexical continuation backwards without materializing all children.
    for (let i = block.childCount - 1; i >= 0; i--) {
      this.check(depth);
      const child = block.child(i);
      if (trivia(child) || child.type === "{" || child.type === "}") continue;
      head = this.statement(child, head, loop, depth);
    }
    return head;
  }

  statement(ast, next, loop, depth) {
    this.check(depth);
    if (ast.type === "block" || ast.type === "constructor_body") return this.sequence(ast, next, loop, depth + 1);
    if (ast.type === "if_statement") {
      const condition = this.field(ast, "condition", depth);
      const consequence = this.field(ast, "consequence", depth);
      const alternative = this.field(ast, "alternative", depth);
      if (!condition || !consequence) return this.boundary(ast, "syntax_error");
      if (this.expressionBoundary(condition, depth)) return this.boundary(ast);
      const literal = this.literalBoolean(condition, depth);
      const branch = this.sourceNode(literal === null ? "condition" : "statement", condition);
      const yes = this.statement(consequence, next, loop, depth + 1);
      const no = alternative ? this.statement(alternative, next, loop, depth + 1) : next;
      if (literal === null) {
        this.connect(branch, yes.node, "true");
        this.connect(branch, no.node, "false");
      } else this.flow(branch, literal ? yes : no);
      return { node: branch, kind: "next" };
    }
    if (ast.type === "while_statement" || ast.type === "for_statement") return this.loop(ast, next, depth);
    if (ast.type === "return_statement" || ast.type === "throw_statement") {
      if (this.expressionBoundary(ast, depth)) return this.boundary(ast);
      const isReturn = ast.type === "return_statement";
      const node = this.sourceNode(isReturn ? "return" : "throw", ast);
      this.connect(node, isReturn ? this.normalExit : this.exceptionalExit, isReturn ? "return" : "throw");
      return { node, kind: "next" };
    }
    if (ast.type === "break_statement" || ast.type === "continue_statement") {
      for (let i = 0; i < ast.namedChildCount; i++) {
        this.check(depth);
        if (!trivia(ast.namedChild(i))) return this.boundary(ast, "unsupported_control_transfer");
      }
      if (!loop) return this.boundary(ast, "unsupported_control_transfer");
      const isBreak = ast.type === "break_statement";
      const node = this.sourceNode(isBreak ? "break" : "continue", ast);
      this.connect(node, isBreak ? loop.breakTo : loop.continueTo, isBreak ? "break" : "continue");
      return { node, kind: "next" };
    }
    if (["try_statement", "try_with_resources_statement"].includes(ast.type)) return this.boundary(ast, "exception_handling");
    if (["switch_expression", "switch_statement", "labeled_statement", "enhanced_for_statement", "do_statement",
      "synchronized_statement", "yield_statement"].includes(ast.type)) return this.boundary(ast, "unsupported_control_transfer");
    if (["local_variable_declaration", "expression_statement", "explicit_constructor_invocation", "empty_statement", ";"].includes(ast.type)) {
      if (this.expressionBoundary(ast, depth)) return this.boundary(ast);
      const node = this.sourceNode("statement", ast);
      this.flow(node, next);
      return { node, kind: "next" };
    }
    // A nested type declaration or other unmodeled statement stops this path. Its methods,
    // if supported, are discovered independently by the file cursor.
    return this.boundary(ast);
  }

  loop(ast, next, depth) {
    const condition = this.field(ast, "condition", depth);
    const body = this.field(ast, "body", depth);
    if (!body || (ast.type === "while_statement" && !condition)) return this.boundary(ast, "syntax_error");
    const init = [], update = [];
    if (ast.type === "for_statement") {
      // The Java grammar permits repeated init/update fields. Preserve their lexical order.
      for (let i = 0; i < ast.childCount; i++) {
        this.check(depth);
        const field = ast.fieldNameForChild(i);
        if (field !== "init" && field !== "update") continue;
        const list = field === "init" ? init : update;
        if (list.length >= JAVA_LIMITS.nodes) throw new Stop("resource_limit");
        list.push(ast.child(i));
      }
    }
    for (const part of [...init, ...(condition ? [condition] : []), ...update]) {
      if (this.expressionBoundary(part, depth)) return this.boundary(ast);
    }
    let header;
    if (condition) header = this.sourceNode("loop_header", condition);
    else {
      this.check(depth);
      const keyword = ast.child(0);
      if (keyword?.type !== "for") return this.boundary(ast, "syntax_error");
      header = this.sourceNode("loop_header", keyword);
    }
    let continuation = { node: header, kind: "back" };
    for (let i = update.length - 1; i >= 0; i--) {
      const node = this.sourceNode("statement", update[i]);
      this.flow(node, continuation);
      continuation = { node, kind: "next" };
    }
    const loopBody = this.statement(body, continuation, { breakTo: next.node, continueTo: continuation.node }, depth + 1);
    // An omitted condition or explicit true is unconditional. Literal false skips the body.
    // Other conditions remain syntactic branches without value or type inference.
    const literal = condition ? this.literalBoolean(condition, depth) : true;
    if (literal === null) {
      this.connect(header, loopBody.node, "true");
      this.connect(header, next.node, "false");
    } else this.connect(header, literal ? loopBody.node : next.node, "next");
    let first = { node: header, kind: "next" };
    for (let i = init.length - 1; i >= 0; i--) {
      const node = this.sourceNode("statement", init[i]);
      this.flow(node, first);
      first = { node, kind: "next" };
    }
    return first;
  }

  build(body) {
    const first = this.statement(body, { node: this.normalExit, kind: "next" }, null, 0);
    this.connect(this.entry, first.node, "next");
    const nodes = this.nodes.slice().sort((a, b) => (a.span?.[0] ?? -1) - (b.span?.[0] ?? -1));
    const ordinal = new Map(nodes.map((node, index) => [node, index]));
    const edges = this.edges.map(edge => ({ kind: edge.kind, from: ordinal.get(edge.from), to: ordinal.get(edge.to) }))
      .sort((a, b) => a.from - b.from);
    return { reasons: [...this.reasons], graph: { nodes, edges } };
  }
}

function callableGraph(node, body, source, check) {
  if (!body) return { reasons: ["declaration_without_body"], graph: null };
  check();
  const parent = node.parent;
  check();
  const owner = parent?.parent;
  let interfaceBodySupported = false;
  for (let i = 0; i < node.namedChildCount; i++) {
    check();
    const child = node.namedChild(i);
    if (child.type !== "modifiers") continue;
    for (let j = 0; j < child.childCount; j++) {
      check();
      const modifier = child.child(j).type;
      if (modifier === "synchronized") return { reasons: ["unsupported_control_transfer"], graph: null };
      if (modifier === "default" || modifier === "static") interfaceBodySupported = true;
    }
  }
  if (parent?.type === "interface_body" && owner?.type === "interface_declaration") {
    // Interface bodies are admitted for explicitly default/static methods only.
    if (!interfaceBodySupported) return { reasons: ["unsupported_syntax"], graph: null };
  } else if (parent?.type !== "class_body" || owner?.type !== "class_declaration") {
    return { reasons: ["unsupported_syntax"], graph: null };
  }
  try { return new JavaFunctionGraph(source, check).build(body); }
  catch (error) {
    if (error instanceof Stop && error.reason === "resource_limit") return { reasons: ["resource_limit"], graph: null };
    throw error;
  }
}

/** Iterative traversal over a single owned tree. Never retain parser nodes in results. */
function extractJavaTree(tree, source, cancellation = () => null, mode = "syntax", maxAstNodes = JAVA_LIMITS.astNodes) {
  if (!Number.isSafeInteger(maxAstNodes) || maxAstNodes < 1 || maxAstNodes > JAVA_LIMITS.astNodes) return reasonResult("resource_limit");
  const cfg = mode === "cfg";
  const spring = mode === "spring";
  let visited = 0;
  let functions = 0;
  let depth = 0;
  let bytes = 0;
  const declarations = [];
  const diagnostics = [];
  const coverageReasons = new Set();
  const evidence = [];
  const springCalls = new Map();
  let excludedDepth = null;
  const malformed = tree.rootNode.hasError;
  const check = (extraDepth = 0) => {
    const reason = cancellation();
    if (reason) throw new Stop(reason);
    if (visited >= maxAstNodes || depth + extraDepth > JAVA_LIMITS.depth) throw new Stop("resource_limit");
    visited++;
  };
  const field = (node, name) => { check(); return node.childForFieldName(name); };
  const child = (node, names) => {
    for (let i = 0; i < node.namedChildCount; i++) {
      check();
      const candidate = node.namedChild(i);
      if (candidate && names.includes(candidate.type)) return candidate;
    }
    return null;
  };
  const reserve = (record, collection, limit) => {
    bytes += Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
    if (collection.length >= limit || bytes > JAVA_LIMITS.resultBytes - 256) throw new Stop("resource_limit");
    collection.push(record);
  };
  const cursor = tree.walk();
  try {
    for (;;) {
      check();
      const node = cursor.currentNode;
      if (excludedDepth !== null && depth <= excludedDepth) excludedDepth = null;
      if (malformed) {
        if (node.isError || node.isMissing) {
          reserve({ code: node.isMissing ? "missing_node" : "syntax_error",
            span: sourceSpan(node, source, true) }, diagnostics, JAVA_LIMITS.diagnostics);
        }
      } else {
        // This grammar includes CR in line comments, while Java ends a comment at lone CR.
        // A CR immediately followed by LF is safe even when the comment span excludes LF.
        if (node.type === "line_comment") {
          const commentWithNext = source.slice(node.startIndex, node.endIndex + 1);
          const loneCr = /\r(?!\n)/.exec(commentWithNext);
          if (loneCr && node.startIndex + loneCr.index < node.endIndex) {
            const offset = node.startIndex + loneCr.index;
            return reasonResult("unsupported_syntax", visited, [{ code: "unsupported_syntax", span: [offset, offset + 1] }]);
          }
        }
        const anonymous = node.type === "class_body" && node.parent?.type === "object_creation_expression";
        if ((cfg || spring) && excludedDepth === null && (anonymous || node.type === "lambda_expression")) {
          excludedDepth = depth;
          coverageReasons.add("unsupported_syntax");
        }
        if (excludedDepth === null && (unsupported.has(node.type) || anonymous)) {
          return reasonResult("unsupported_syntax", visited, [{ code: "unsupported_syntax", span: sourceSpan(node, source) }]);
        }
        const kind = types.get(node.type);
        const callable = kind === "method" || kind === "constructor";
        if (spring && excludedDepth === null) {
          // Nested named types require lexical type-name shadowing analysis. Defer the file.
          if ((kind === "class" || kind === "interface") && node.parent?.type !== "program") {
            return reasonResult("unsupported_syntax", visited, [{ code: "unsupported_syntax", span: sourceSpan(node, source) }]);
          }
          springRecords(node, { check, field, child, span: n => sourceSpan(n, source),
            emit: record => {
              if (evidence.length + declarations.length >= JAVA_LIMITS.records) throw new Stop("resource_limit");
              reserve(record, evidence, JAVA_LIMITS.records);
            }, calls: springCalls,
            stop: (reason = "resource_limit") => { throw new Stop(reason); } });
        }
        if (kind && excludedDepth === null && (!cfg || callable) && (!spring || kind !== "parameter" && kind !== "annotation")) {
          if (callable && ++functions > JAVA_LIMITS.functions) throw new Stop("resource_limit");
          let name = kind === "package" || kind === "import" ? child(node, ["scoped_identifier", "identifier"]) : field(node, "name");
          if (node.type === "spread_parameter") {
            const variable = child(node, ["variable_declarator"]);
            name = variable && field(variable, "name");
          }
          const body = callable || kind === "class" || kind === "interface" ? field(node, "body") : null;
          const parameters = callable ? field(node, "parameters") : null;
          if (!name || (callable && !parameters) || ((kind === "constructor" || kind === "class" || kind === "interface") && !body)) {
            throw new Stop("unsupported_syntax");
          }
          const declaration = { kind, span: sourceSpan(node, source), name: sourceSpan(name, source),
            body: body ? sourceSpan(body, source) : null,
            parameters: parameters ? sourceSpan(parameters, source) : null };
          const result = cfg ? { ...declaration, ...callableGraph(node, body, source, check) } : declaration;
          if (spring && evidence.length + declarations.length >= JAVA_LIMITS.records) throw new Stop("resource_limit");
          reserve(result, declarations, JAVA_LIMITS.records);
        }
        // Trivia is never emitted; a line_comment may end between CR and LF.
      }
      if (cursor.gotoFirstChild()) { depth++; continue; }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) {
          if (malformed) return reasonResult("syntax_error", visited, diagnostics);
          return { reason: null, declarations, diagnostics, astNodesVisited: visited,
            ...(cfg || spring ? { coverageReasons: [...coverageReasons] } : {}), ...(spring ? { evidence } : {}) };
        }
        depth--;
      }
    }
  } catch (error) {
    return reasonResult(error instanceof Stop ? error.reason : "parser_failure", visited);
  } finally {
    cursor.delete();
  }
}

async function parseJava(source, cancellation = () => null, mode = "syntax", maxAstNodes = JAVA_LIMITS.astNodes) {
  if (mode !== "syntax" && mode !== "cfg" && mode !== "spring") return reasonResult("parser_failure");
  if (!Number.isSafeInteger(maxAstNodes) || maxAstNodes < 1 || maxAstNodes > JAVA_LIMITS.astNodes) return reasonResult("resource_limit");
  if (typeof source !== "string" || source.length > JAVA_LIMITS.sourceBytes ||
      Buffer.byteLength(source, "utf8") > JAVA_LIMITS.sourceBytes) return reasonResult("resource_limit");
  if (!source.isWellFormed() || source.includes("\0")) return reasonResult("syntax_error");
  // Java Unicode escapes are preprocessed before lexical analysis. The grammar's raw
  // input is insufficient to establish their semantics, so fail closed for this subset.
  const escape = /\\u+[0-9a-fA-F]{4}/.exec(source);
  if (escape) return reasonResult("unsupported_syntax", 0, [{ code: "unsupported_syntax",
    span: [escape.index, escape.index + escape[0].length] }]);
  let parser;
  let tree;
  let initialized = false;
  try {
    const initialReason = cancellation();
    if (initialReason) return reasonResult(initialReason);
    const runtime = trustedAsset(ASSETS.runtime);
    const grammar = trustedAsset(ASSETS.grammar);
    // Resolve only the packaged runtime in this application layout, never an ancestor module.
    const W = require(join(root, "node_modules", "web-tree-sitter", "web-tree-sitter.cjs"));
    await W.Parser.init({ wasmBinary: runtime, locateFile: () => join(root, "node_modules", ...ASSETS.runtime.slice(0, 2)) });
    const language = await W.Language.load(grammar);
    if (language.abiVersion !== JAVA_ABI || JAVA_ABI < W.MIN_COMPATIBLE_VERSION || JAVA_ABI > W.LANGUAGE_VERSION) {
      return reasonResult("parser_unavailable");
    }
    parser = new W.Parser();
    parser.setLanguage(language);
    initialized = true;
    const reason = cancellation();
    if (reason) return reasonResult(reason);
    tree = parser.parse(source, null, { progressCallback: () => cancellation() !== null });
    if (!tree) return reasonResult(cancellation() ?? "parser_failure");
    const parsed = extractJavaTree(tree, source, cancellation, mode, maxAstNodes);
    return cancellation() ? reasonResult(cancellation(), parsed.astNodesVisited) : parsed;
  } catch (error) {
    return reasonResult(error instanceof Stop ? error.reason : initialized ? "parser_failure" : "parser_unavailable");
  } finally {
    try { tree?.delete(); } finally { parser?.delete(); }
  }
}

module.exports = { parseJava, extractJavaTree };
