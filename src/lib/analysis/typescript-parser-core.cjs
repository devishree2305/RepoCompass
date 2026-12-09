"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS is required for the shared parser core. */

const ts = require("typescript");

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_AST_NODES = 200_000;
const MAX_AST_DEPTH = 256;
const MAX_SYMBOLS = 300;
const MAX_MODULE_REFERENCES = 200;
const MAX_BINDINGS = 200;
const MAX_BINDINGS_PER_REFERENCE = 100;
const MAX_DIAGNOSTICS = 50;
const MAX_NAME_LENGTH = 120;
const MAX_SPECIFIER_LENGTH = 256;
const MAX_EXPORTED_NAMES = 100;
const MAX_RESULT_BYTES = 256 * 1024;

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
  if (typeof fileName !== "string" || fileName.length > 512 || typeof sourceText !== "string") throw new TypeError("unsupported_source");
  const extension = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
  if (!EXTENSIONS.has(extension)) throw new TypeError("unsupported_source");
  if (Buffer.byteLength(sourceText, "utf8") > MAX_SOURCE_BYTES) throw new TypeError("source_too_large");

  const [scriptKind, language, kindName] = EXTENSIONS.get(extension);
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const symbols = [];
  const moduleReferences = [];
  const localExports = new Map();
  let symbolCount = 0;
  let bindingCount = 0;
  let exportNameCount = 0;
  let symbolsTruncated = false;
  let moduleReferencesTruncated = false;
  let bindingsTruncated = false;
  let boundedValuesTruncated = false;

  function position(offset) {
    const safeOffset = Math.max(0, Math.min(sourceText.length, offset));
    const lineAndCharacter = sourceFile.getLineAndCharacterOfPosition(safeOffset);
    return { offset: safeOffset, line: lineAndCharacter.line + 1, column: lineAndCharacter.character + 1 };
  }

  function range(node) {
    return { start: position(node.getStart(sourceFile)), end: position(node.getEnd()) };
  }

  function boundedName(name) {
    if (typeof name !== "string") return "";
    if (name.length > MAX_NAME_LENGTH) boundedValuesTruncated = true;
    return name.slice(0, MAX_NAME_LENGTH);
  }

  function addSymbol(name, kind, node, enclosing, declarationModifier = false, defaultExport = false) {
    const safeName = boundedName(name);
    if (!safeName) return null;
    if (symbolCount >= MAX_SYMBOLS) {
      symbolsTruncated = true;
      return null;
    }
    symbolCount += 1;
    const symbol = {
      name: safeName,
      kind,
      ...(enclosing ? { enclosing: { name: boundedName(enclosing.name), kind: enclosing.kind } } : {}),
      export: { declarationModifier, default: defaultExport, exportedNames: [] },
      range: range(node),
    };
    symbols.push(symbol);
    return symbol;
  }

  function modifiers(node) {
    const values = ts.canHaveModifiers(node) ? ts.getModifiers(node) || [] : [];
    return {
      exported: values.some((value) => value.kind === ts.SyntaxKind.ExportKeyword),
      default: values.some((value) => value.kind === ts.SyntaxKind.DefaultKeyword),
    };
  }

  function propertyName(name) {
    if (!name || ts.isComputedPropertyName(name)) return null;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
    if (ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
    return null;
  }

  function bindingIdentifiers(name) {
    const output = [];
    const stack = [name];
    while (stack.length > 0 && output.length < MAX_BINDINGS_PER_REFERENCE) {
      const current = stack.pop();
      if (!current) continue;
      if (ts.isIdentifier(current)) output.push(current.text);
      else if (ts.isObjectBindingPattern(current) || ts.isArrayBindingPattern(current)) {
        for (let index = current.elements.length - 1; index >= 0; index -= 1) {
          const element = current.elements[index];
          if (ts.isBindingElement(element)) stack.push(element.name);
        }
      }
    }
    return { names: output, truncated: stack.length > 0 };
  }

  function addReference(kind, specifier, node, typeOnly = false, bindings = []) {
    if (moduleReferences.length >= MAX_MODULE_REFERENCES) {
      moduleReferencesTruncated = true;
      return;
    }
    const safeBindings = [];
    for (const binding of bindings) {
      if (bindingCount >= MAX_BINDINGS || safeBindings.length >= MAX_BINDINGS_PER_REFERENCE) {
        bindingsTruncated = true;
        break;
      }
      safeBindings.push({
        kind: binding.kind,
        ...(binding.typeOnly !== undefined ? { typeOnly: Boolean(binding.typeOnly) } : {}),
        ...(binding.imported !== undefined ? { imported: boundedName(binding.imported) } : {}),
        ...(binding.local !== undefined ? { local: boundedName(binding.local) } : {}),
        ...(binding.exported !== undefined ? { exported: boundedName(binding.exported) } : {}),
      });
      bindingCount += 1;
    }
    const specifierTruncated = typeof specifier === "string" && specifier.length > MAX_SPECIFIER_LENGTH;
    if (specifierTruncated) boundedValuesTruncated = true;
    moduleReferences.push({
      kind,
      specifier: typeof specifier === "string" && !specifierTruncated ? specifier : null,
      specifierTruncated,
      typeOnly,
      bindings: safeBindings,
      range: range(node),
    });
  }

  function importBindings(clause) {
    if (!clause) return [{ kind: "side-effect", typeOnly: false }];
    const result = [];
    if (clause.name) result.push({ kind: "default", imported: "default", local: clause.name.text, typeOnly: Boolean(clause.isTypeOnly) });
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        result.push({ kind: "namespace", imported: "*", local: clause.namedBindings.name.text, typeOnly: Boolean(clause.isTypeOnly) });
      } else {
        for (const element of clause.namedBindings.elements) {
          result.push({ kind: "named", imported: element.propertyName?.text || element.name.text, local: element.name.text, typeOnly: Boolean(clause.isTypeOnly || element.isTypeOnly) });
        }
      }
    }
    return result;
  }

  function rememberLocalExport(localName, exportedName) {
    if (!localName) return;
    if (exportNameCount >= MAX_EXPORTED_NAMES) {
      boundedValuesTruncated = true;
      return;
    }
    exportNameCount += 1;
    const values = localExports.get(localName) || [];
    values.push(exportedName);
    localExports.set(localName, values);
  }

  function visitTopLevelExports() {
    for (const statement of sourceFile.statements) {
      if (ts.isExportDeclaration(statement)) {
        const specifier = statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : null;
        const typeOnly = Boolean(statement.isTypeOnly);
        if (statement.moduleSpecifier && !specifier) {
          const bindings = statement.exportClause && ts.isNamedExports(statement.exportClause)
            ? statement.exportClause.elements.map((element) => ({ kind: "named", imported: element.propertyName?.text || element.name.text, exported: element.name.text, typeOnly: typeOnly || Boolean(element.isTypeOnly) }))
            : [{ kind: "all", imported: "*", exported: "*", typeOnly }];
          addReference(statement.exportClause ? "re-export" : "export-all", null, statement, typeOnly, bindings);
        } else if (!statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          const bindings = statement.exportClause.elements.map((element) => {
            const local = element.propertyName?.text || element.name.text;
            const exported = element.name.text;
            rememberLocalExport(local, exported);
            return { kind: "named", local, exported, typeOnly: typeOnly || Boolean(element.isTypeOnly) };
          });
          addReference("local-export", null, statement, typeOnly, bindings);
        } else if (specifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          const bindings = statement.exportClause.elements.map((element) => ({
            kind: "named",
            imported: element.propertyName?.text || element.name.text,
            exported: element.name.text,
            typeOnly: typeOnly || Boolean(element.isTypeOnly),
          }));
          addReference("re-export", specifier, statement, typeOnly, bindings);
        } else if (specifier && statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
          addReference("re-export", specifier, statement, typeOnly, [{ kind: "namespace", exported: statement.exportClause.name.text, typeOnly }]);
        } else if (specifier) {
          addReference("export-all", specifier, statement, typeOnly, [{ kind: "all", imported: "*", exported: "*", typeOnly }]);
        }
      } else if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
        const exported = statement.isExportEquals ? "export=" : "default";
        rememberLocalExport(statement.expression.text, exported);
        addReference("local-export", null, statement, false, [{ kind: "default", local: statement.expression.text, exported }]);
      }
    }
  }

  visitTopLevelExports();

  const roots = sourceFile.statements.map((node) => ({ node, depth: 1, enclosing: undefined, inheritedExport: false }));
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
    const nodeModifiers = modifiers(node);
    const directExport = nodeModifiers.exported || current.inheritedExport;
    let symbol = null;
    let childEnclosing = current.enclosing;
    let childInheritedExport = false;
    if (ts.isVariableStatement(node)) childInheritedExport = directExport;

    if (ts.isFunctionDeclaration(node) && node.name) {
      symbol = addSymbol(node.name.text, "function", node, current.enclosing, directExport, nodeModifiers.default);
    } else if (ts.isClassDeclaration(node) && node.name) {
      symbol = addSymbol(node.name.text, "class", node, current.enclosing, directExport, nodeModifiers.default);
    } else if (ts.isInterfaceDeclaration(node)) {
      symbol = addSymbol(node.name.text, "interface", node, current.enclosing, directExport, nodeModifiers.default);
    } else if (ts.isTypeAliasDeclaration(node)) {
      symbol = addSymbol(node.name.text, "type", node, current.enclosing, directExport, nodeModifiers.default);
    } else if (ts.isEnumDeclaration(node)) {
      symbol = addSymbol(node.name.text, "enum", node, current.enclosing, directExport, nodeModifiers.default);
    } else if (ts.isVariableDeclaration(node)) {
      const extracted = bindingIdentifiers(node.name);
      if (extracted.truncated) bindingsTruncated = true;
      const initializer = node.initializer;
      const kind = initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) ? "function" : "variable";
      for (const name of extracted.names) {
        const added = addSymbol(name, kind, node, current.enclosing, current.inheritedExport, false);
        symbol ||= added;
      }
    } else if (ts.isMethodDeclaration(node)) {
      const name = propertyName(node.name);
      if (name) symbol = addSymbol(name, "method", node, current.enclosing, false, false);
    } else if (ts.isConstructorDeclaration(node)) {
      symbol = addSymbol("constructor", "constructor", node, current.enclosing, false, false);
    } else if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      const name = propertyName(node.name);
      if (name) symbol = addSymbol(name, "method", node, current.enclosing, false, false);
    } else if (ts.isFunctionExpression(node) && node.name) {
      symbol = addSymbol(node.name.text, "function", node, current.enclosing, false, false);
    }

    if (symbol && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isFunctionExpression(node) || ts.isVariableDeclaration(node))) {
      childEnclosing = { name: symbol.name, kind: symbol.kind };
    }

    if (ts.isImportDeclaration(node)) {
      const specifier = ts.isStringLiteralLike(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
      addReference("import", specifier, node, Boolean(node.importClause?.isTypeOnly), importBindings(node.importClause));
    } else if (ts.isImportEqualsDeclaration(node)) {
      const reference = node.moduleReference;
      if (!ts.isExternalModuleReference(reference)) {
        addReference("local-alias", null, node, Boolean(node.isTypeOnly), [{ kind: "named", local: node.name.text, typeOnly: Boolean(node.isTypeOnly) }]);
      } else {
        const specifier = reference.expression && ts.isStringLiteralLike(reference.expression) ? reference.expression.text : null;
        addReference("import-equals", specifier, node, Boolean(node.isTypeOnly), [{ kind: "namespace", imported: "*", local: node.name.text, typeOnly: Boolean(node.isTypeOnly) }]);
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) addReference("dynamic-import", argument.text, node);
      else addReference("computed-import", null, node);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) addReference("require", argument.text, node);
      else addReference("nonliteral-require", null, node);
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      const specifier = ts.isLiteralTypeNode(argument) && ts.isStringLiteralLike(argument.literal) ? argument.literal.text : null;
      addReference("import-type", specifier, node, true);
    }

    ts.forEachChild(node, (child) => {
      stack.push({ node: child, depth: current.depth + 1, enclosing: childEnclosing, inheritedExport: childInheritedExport });
    });
  }

  for (const symbol of symbols) {
    const names = symbol.enclosing ? [] : localExports.get(symbol.name) || [];
    symbol.export.exportedNames = [...new Set(names)].map(boundedName).sort(compareText);
    if (symbol.export.exportedNames.includes("default")) symbol.export.default = true;
  }

  const diagnostics = sourceFile.parseDiagnostics.slice(0, MAX_DIAGNOSTICS).map((diagnostic) => ({
    code: diagnostic.code,
    start: typeof diagnostic.start === "number" ? diagnostic.start : null,
    length: typeof diagnostic.length === "number" ? diagnostic.length : null,
  }));
  symbols.sort((left, right) => left.range.start.offset - right.range.start.offset || left.range.end.offset - right.range.end.offset || compareText(left.name, right.name));
  moduleReferences.sort((left, right) => left.range.start.offset - right.range.start.offset || left.range.end.offset - right.range.end.offset || compareText(left.kind, right.kind));

  const result = {
    language,
    scriptKind: kindName,
    symbols,
    moduleReferences,
    diagnostics,
    astNodesVisited: Math.min(visited, MAX_AST_NODES),
    traversalTruncated,
    symbolsTruncated,
    moduleReferencesTruncated,
    bindingsTruncated,
    boundedValuesTruncated,
    diagnosticsTruncated: sourceFile.parseDiagnostics.length > MAX_DIAGNOSTICS,
    resultTruncated: false,
  };
  while (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_RESULT_BYTES) {
    result.resultTruncated = true;
    if (result.moduleReferences.length > 0) {
      result.moduleReferences.pop();
      result.moduleReferencesTruncated = true;
    } else if (result.symbols.length > 0) {
      result.symbols.pop();
      result.symbolsTruncated = true;
    } else if (result.diagnostics.length > 0) {
      result.diagnostics.pop();
      result.diagnosticsTruncated = true;
    } else {
      break;
    }
  }
  return result;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

module.exports = { parseSource, MAX_SOURCE_BYTES };
