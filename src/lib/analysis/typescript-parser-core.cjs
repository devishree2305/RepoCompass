"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS is required for the shared parser core. */

const ts = require("typescript");

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_AST_NODES = 200_000;
const MAX_AST_DEPTH = 256;
const MAX_DECLARATIONS = 200;
const MAX_MODULE_REFERENCES = 200;
const MAX_DIAGNOSTICS = 50;
const MAX_NAME_LENGTH = 120;
const MAX_SPECIFIER_LENGTH = 256;

const EXTENSIONS = new Map([
  [".js", [ts.ScriptKind.JS, "javascript", "js"]],
  [".mjs", [ts.ScriptKind.JS, "javascript", "js"]],
  [".cjs", [ts.ScriptKind.JS, "javascript", "js"]],
  [".jsx", [ts.ScriptKind.JSX, "javascript", "jsx"]],
  [".ts", [ts.ScriptKind.TS, "typescript", "ts"]],
  [".mts", [ts.ScriptKind.TS, "typescript", "ts"]],
  [".cts", [ts.ScriptKind.TS, "typescript", "ts"]],
  [".tsx", [ts.ScriptKind.TSX, "typescript", "tsx"]],
]);

function parseSource(fileName, sourceText) {
  if (typeof fileName !== "string" || fileName.length > 512 || typeof sourceText !== "string" || !EXTENSIONS.has(fileName.slice(fileName.lastIndexOf(".")).toLowerCase())) {
    throw new TypeError("unsupported_source");
  }
  if (Buffer.byteLength(sourceText, "utf8") > MAX_SOURCE_BYTES) throw new TypeError("source_too_large");

  const extension = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
  const [scriptKind, language, kindName] = EXTENSIONS.get(extension);
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const declarations = [];
  const moduleReferences = [];
  let declarationsTruncated = false;
  let moduleReferencesTruncated = false;

  function position(offset) {
    const safeOffset = Math.max(0, Math.min(sourceText.length, offset));
    const lineAndCharacter = sourceFile.getLineAndCharacterOfPosition(safeOffset);
    return { offset: safeOffset, line: lineAndCharacter.line + 1, column: lineAndCharacter.character + 1 };
  }

  function range(node) {
    return { start: position(node.getStart(sourceFile)), end: position(node.getEnd()) };
  }

  function addDeclaration(kind, node, nameNode) {
    if (!nameNode || !nameNode.text) return;
    if (declarations.length >= MAX_DECLARATIONS) {
      declarationsTruncated = true;
      return;
    }
    declarations.push({ kind, name: String(nameNode.text).slice(0, MAX_NAME_LENGTH), range: range(node) });
  }

  function addModuleReference(kind, node, literal) {
    if (!literal || typeof literal.text !== "string") return;
    if (moduleReferences.length >= MAX_MODULE_REFERENCES) {
      moduleReferencesTruncated = true;
      return;
    }
    moduleReferences.push({ kind, specifier: literal.text.slice(0, MAX_SPECIFIER_LENGTH), range: range(node) });
  }

  const roots = sourceFile.statements.map((node) => ({ node, depth: 1 }));
  const stack = roots.reverse();
  let visited = 0;
  let traversalTruncated = false;

  while (stack.length > 0) {
    const current = stack.pop();
    visited += 1;
    if (visited > MAX_AST_NODES || current.depth > MAX_AST_DEPTH) {
      traversalTruncated = true;
      break;
    }
    const node = current.node;

    if (ts.isFunctionDeclaration(node)) addDeclaration("function", node, node.name);
    else if (ts.isClassDeclaration(node)) addDeclaration("class", node, node.name);
    else if (ts.isInterfaceDeclaration(node)) addDeclaration("interface", node, node.name);
    else if (ts.isTypeAliasDeclaration(node)) addDeclaration("type", node, node.name);
    else if (ts.isEnumDeclaration(node)) addDeclaration("enum", node, node.name);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) addDeclaration("variable", node, node.name);

    if (ts.isImportDeclaration(node)) addModuleReference("import", node, node.moduleSpecifier);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier) addModuleReference("re-export", node, node.moduleSpecifier);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
      addModuleReference("dynamic-import", node, node.arguments[0]);
    }

    ts.forEachChild(node, (child) => {
      stack.push({ node: child, depth: current.depth + 1 });
    });
  }

  return {
    language,
    scriptKind: kindName,
    declarations,
    moduleReferences,
    diagnostics: sourceFile.parseDiagnostics.slice(0, MAX_DIAGNOSTICS).map((diagnostic) => ({
      code: diagnostic.code,
      start: typeof diagnostic.start === "number" ? diagnostic.start : null,
      length: typeof diagnostic.length === "number" ? diagnostic.length : null,
    })),
    astNodesVisited: Math.min(visited, MAX_AST_NODES),
    traversalTruncated,
    declarationsTruncated,
    moduleReferencesTruncated,
    diagnosticsTruncated: sourceFile.parseDiagnostics.length > MAX_DIAGNOSTICS,
  };
}

module.exports = { parseSource, MAX_SOURCE_BYTES };
