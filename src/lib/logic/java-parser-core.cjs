"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Traced Node worker asset. */

const { createHash } = require("node:crypto");
const { readFileSync, statSync } = require("node:fs");
const { join, resolve } = require("node:path");

const { JAVA_LIMITS, JAVA_ABI } = require("./java-parser-limits.cjs");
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

/** Iterative traversal over a single owned tree. Never retain parser nodes in results. */
function extractJavaTree(tree, source, cancellation = () => null) {
  let visited = 0;
  let functions = 0;
  let depth = 0;
  let bytes = 0;
  const declarations = [];
  const diagnostics = [];
  const malformed = tree.rootNode.hasError;
  const check = () => {
    const reason = cancellation();
    if (reason) throw new Stop(reason);
    if (visited >= JAVA_LIMITS.astNodes || depth > JAVA_LIMITS.depth) throw new Stop("resource_limit");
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
        if (unsupported.has(node.type) || (node.type === "class_body" && node.parent?.type === "object_creation_expression")) {
          return reasonResult("unsupported_syntax", visited, [{ code: "unsupported_syntax", span: sourceSpan(node, source) }]);
        }
        const kind = types.get(node.type);
        if (kind) {
          const callable = kind === "method" || kind === "constructor";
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
          reserve({ kind, span: sourceSpan(node, source), name: sourceSpan(name, source),
            body: body ? sourceSpan(body, source) : null,
            parameters: parameters ? sourceSpan(parameters, source) : null }, declarations, JAVA_LIMITS.records);
        }
        // Trivia is never emitted; a line_comment may end between CR and LF.
      }
      if (cursor.gotoFirstChild()) { depth++; continue; }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) {
          if (malformed) return reasonResult("syntax_error", visited, diagnostics);
          return { reason: null, declarations, diagnostics, astNodesVisited: visited };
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

async function parseJava(source, cancellation = () => null) {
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
    const parsed = extractJavaTree(tree, source, cancellation);
    return cancellation() ? reasonResult(cancellation(), parsed.astNodesVisited) : parsed;
  } catch (error) {
    return reasonResult(error instanceof Stop ? error.reason : initialized ? "parser_failure" : "parser_unavailable");
  } finally {
    try { tree?.delete(); } finally { parser?.delete(); }
  }
}

module.exports = { parseJava, extractJavaTree };
