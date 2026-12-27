import ts from "typescript";
import {
  LOGIC_LIMITS, LOGIC_REASONS, type LogicEdge, type LogicFileIdentity,
  type LogicFileUsage, type LogicFunctionDefinition, type LogicFunctionResult,
  type LogicGraph, type LogicNode, type LogicRange, type LogicReason,
} from "./contracts";
import { edgeId, functionId, graphId, nodeId } from "./identity";
import { LogicSourceIndex } from "./source-ranges";
import { validateLogicFileIdentity, validateLogicResult } from "./validation";

export const TYPESCRIPT_LOGIC_EXTRACTOR_VERSION = "typescript-5.9.3-cfg-1";

export interface TypeScriptLogicFileResult {
  coverage: "complete" | "partial" | "unsupported";
  reasons: LogicReason[];
  functions: LogicFunctionResult[];
  /** Source bytes admitted, actual AST visits, retained functions and observed elapsed time.
   * Elapsed time can exceed the cooperative deadline because parsing is synchronous. */
  usage: LogicFileUsage;
}

const scriptKinds = {
  js: ts.ScriptKind.JS, jsx: ts.ScriptKind.JSX, ts: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX,
} as const;

// Recursion is limited independently of the AST budget, including blocks which emit no nodes.
const MAX_STRUCTURED_DEPTH = 128;
const PLACEHOLDER_ID = "0".repeat(64);

class ExtractionStop extends Error {
  constructor(readonly reason: LogicReason) { super(reason); }
}

class FileBudget {
  readonly started = performance.now();
  visited = 0;

  constructor(private readonly timeoutMs: number, private readonly maxAstNodes: number) {}

  check(): void {
    if (performance.now() - this.started >= this.timeoutMs) {
      throw new ExtractionStop("parser_timeout");
    }
  }

  visit(): void {
    this.check();
    if (this.visited >= this.maxAstNodes) throw new ExtractionStop("resource_limit");
    this.visited++;
  }
}

/** Iterative, source-ordered AST walk. Charge each discovered child before retaining it. */
function walk(root: ts.Node, budget: FileBudget, descend: (node: ts.Node) => boolean): void {
  budget.visit();
  const pending = [root];
  while (pending.length) {
    budget.check();
    const node = pending.pop()!;
    if (!descend(node)) continue;
    const children: ts.Node[] = [];
    ts.forEachChild(node, child => {
      budget.visit();
      children.push(child);
    });
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
}

type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction |
  ts.MethodDeclaration | ts.ConstructorDeclaration | ts.GetAccessorDeclaration |
  ts.SetAccessorDeclaration | ts.MethodSignature | ts.CallSignatureDeclaration |
  ts.ConstructSignatureDeclaration | ts.FunctionTypeNode | ts.ConstructorTypeNode;

function isFunction(node: ts.Node): node is FunctionNode {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) ||
    ts.isMethodSignature(node) || ts.isCallSignatureDeclaration(node) ||
    ts.isConstructSignatureDeclaration(node) || ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node);
}

function functionBody(node: FunctionNode): ts.ConciseBody | undefined {
  return "body" in node ? node.body : undefined;
}

function boundedText(text: string, start: number, end: number): string {
  let limit = Math.min(end, start + LOGIC_LIMITS.labelLength);
  const last = text.charCodeAt(limit - 1);
  if (limit < end && last >= 0xd800 && last <= 0xdbff) limit--;
  return text.slice(start, limit).replace(/\0/g, "\ufffd");
}

function variableName(node: ts.Node, budget: FileBudget): ts.Identifier | undefined {
  let current = node;
  while (current.parent && (ts.isParenthesizedExpression(current.parent) ||
    ts.isAsExpression(current.parent) || ts.isTypeAssertionExpression(current.parent) ||
    ts.isSatisfiesExpression(current.parent) || ts.isNonNullExpression(current.parent))) {
    budget.visit();
    current = current.parent;
  }
  const parent = current.parent;
  return parent && ts.isVariableDeclaration(parent) && parent.initializer === current &&
    ts.isIdentifier(parent.name) ? parent.name : undefined;
}

function definitionFor(node: FunctionNode, file: LogicFileIdentity, source: ts.SourceFile,
  index: LogicSourceIndex, boundName: ts.Identifier | undefined): LogicFunctionDefinition {
  const body = functionBody(node);
  const name = boundName ?? ("name" in node ? node.name : undefined);
  const definition: LogicFunctionDefinition = {
    id: "",
    name: name ? boundedText(source.text, name.getStart(source), name.getEnd()) :
      ts.isConstructorDeclaration(node) ? "constructor" : null,
    declaration: index.range(node.getStart(source), node.getEnd()),
    body: body ? index.range(body.getStart(source), body.getEnd()) : null,
  };
  definition.id = functionId(file, definition);
  return definition;
}

function unsupportedFunction(node: FunctionNode, boundName: ts.Identifier | undefined, budget: FileBudget): LogicReason | null {
  if (!functionBody(node)) return "declaration_without_body";
  if (("asteriskToken" in node && node.asteriskToken) ||
    (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(modifier => { budget.visit(); return modifier.kind === ts.SyntaxKind.AsyncKeyword; }))) {
    return "async_or_generator";
  }
  if (ts.isFunctionExpression(node) && !boundName) return "unsupported_syntax";
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) ||
    (ts.isMethodDeclaration(node) && !ts.isClassLike(node.parent)) ||
    ("name" in node && node.name && ts.isComputedPropertyName(node.name))) return "unsupported_syntax";
  // Entry represents execution of the body. Parameter initialization/destructuring is outside this subset.
  if (node.parameters.some(parameter => {
    budget.visit();
    return parameter.initializer || !ts.isIdentifier(parameter.name);
  })) {
    return "unsupported_syntax";
  }
  return null;
}

const shortCircuitOperators = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function unwrapExpression(expression: ts.Expression, budget: FileBudget): ts.Expression {
  let current = expression;
  budget.visit();
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) {
    budget.visit();
    current = current.expression;
  }
  return current;
}

function hasUnsupportedCall(node: ts.CallExpression | ts.NewExpression, budget: FileBudget): boolean {
  const callee = unwrapExpression(node.expression, budget);
  if (callee.kind === ts.SyntaxKind.ImportKeyword || ts.isElementAccessExpression(callee) ||
    ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) return true;
  return node.arguments?.some(argument => {
    const value = unwrapExpression(argument, budget);
    return ts.isArrowFunction(value) || ts.isFunctionExpression(value);
  }) ?? false;
}

/** Find unsupported branching in an otherwise opaque expression/statement, without entering nested functions. */
function expressionBoundary(root: ts.Node, budget: FileBudget): LogicReason | null {
  let reason: LogicReason | null = null;
  walk(root, budget, node => {
    if (reason) return false;
    if (isFunction(node)) {
      // A computed method/accessor name is evaluated while constructing its object.
      // The nested body is still a separate analysis unit.
      if ("name" in node && node.name && ts.isComputedPropertyName(node.name)) reason = "unsupported_syntax";
      return false;
    }
    if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
      reason = "async_or_generator";
      return false;
    }
    if (ts.isVariableDeclarationList(node)) {
      // Explicit resource management introduces a scope-exit disposal path.
      if ((node.flags & ts.NodeFlags.Using) !== 0) {
        reason = (node.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing ?
          "async_or_generator" : "exception_handling";
        return false;
      }
      // The syntax parser does not diagnose every grammar error, including a
      // missing const/destructuring initializer outside an excluded for-in/of statement.
      if (node.declarations.some(declaration => {
        budget.visit();
        return !declaration.initializer &&
          ((node.flags & ts.NodeFlags.Const) !== 0 || !ts.isIdentifier(declaration.name));
      })) {
        reason = "syntax_error";
        return false;
      }
    }
    if (ts.isConditionalExpression(node) || (ts.isBinaryExpression(node) &&
        shortCircuitOperators.has(node.operatorToken.kind)) ||
        (node.flags & ts.NodeFlags.OptionalChain) !== 0 ||
        ts.isClassExpression(node) || ts.isTaggedTemplateExpression(node) ||
        (ts.isBindingElement(node) && !!node.initializer) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          (ts.isArrayLiteralExpression(node.left) || ts.isObjectLiteralExpression(node.left))) ||
        ((ts.isCallExpression(node) || ts.isNewExpression(node)) && hasUnsupportedCall(node, budget))) {
      reason = "unsupported_syntax";
      return false;
    }
    return true;
  });
  return reason;
}

type DraftNode = Omit<LogicNode, "id" | "ordinal" | "reachable">;
interface DraftEdge { from: DraftNode; to: DraftNode; kind: LogicEdge["kind"] }
interface Destination { node: DraftNode; kind: "next" | "back" }
interface LoopTargets { breakTo: DraftNode; continueTo: DraftNode }

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

class FunctionGraph {
  private nodes: DraftNode[] = [];
  private edges: DraftEdge[] = [];
  private reasons = new Set<LogicReason>();
  private bytes: number;
  private readonly key: string;
  private readonly entry: DraftNode;
  private readonly normalExit: DraftNode;
  private readonly exceptionalExit: DraftNode;

  constructor(private readonly file: LogicFileIdentity, private readonly definition: LogicFunctionDefinition,
    private readonly source: ts.SourceFile, private readonly sourceIndex: LogicSourceIndex,
    private readonly budget: FileBudget) {
    this.key = graphId(definition.id);
    // Reserve the complete envelope, even if all reason codes were present. Each record
    // is charged using maximum-width ordinals/IDs and the longer reachability boolean.
    this.bytes = serializedBytes({ file, definition, coverage: "complete", reasons: LOGIC_REASONS,
      graph: { id: this.key, nodes: [], edges: [] } });
    this.entry = this.addNode("entry", null, "Entry");
    this.normalExit = this.addNode("normal_exit", null, "Normal exit");
    this.exceptionalExit = this.addNode("exceptional_exit", null, "Exceptional exit");
  }

  private reserve(bytes: number): void {
    this.budget.check();
    if (this.bytes + bytes > LOGIC_LIMITS.responseBytesPerFunction) throw new ExtractionStop("resource_limit");
    this.bytes += bytes;
  }

  private addNode(kind: LogicNode["kind"], range: LogicRange | null, label: string,
    reason: LogicReason | null = null): DraftNode {
    if (this.nodes.length >= LOGIC_LIMITS.nodesPerFunction) throw new ExtractionStop("resource_limit");
    const node = { kind, range, label, reason };
    this.reserve(serializedBytes({ ...node, id: PLACEHOLDER_ID, ordinal: LOGIC_LIMITS.nodesPerFunction - 1,
      reachable: false }) + 1);
    this.nodes.push(node);
    return node;
  }

  private sourceNode(kind: LogicNode["kind"], ast: ts.Node, reason: LogicReason | null = null): DraftNode {
    const start = ast.getStart(this.source);
    const end = ast.getEnd();
    return this.addNode(kind, this.sourceIndex.range(start, end),
      boundedText(this.source.text, start, end), reason);
  }

  private connect(from: DraftNode, to: DraftNode, kind: LogicEdge["kind"]): void {
    if (this.edges.length >= LOGIC_LIMITS.edgesPerFunction) throw new ExtractionStop("resource_limit");
    this.reserve(serializedBytes({ id: PLACEHOLDER_ID, ordinal: LOGIC_LIMITS.edgesPerFunction - 1,
      from: PLACEHOLDER_ID, to: PLACEHOLDER_ID, kind }) + 1);
    this.edges.push({ from, to, kind });
  }

  private flow(from: DraftNode, to: Destination): void {
    this.connect(from, to.node, to.node.kind === "unsupported_boundary" ? "unknown" : to.kind);
  }

  private boundary(ast: ts.Node, reason: LogicReason): Destination {
    this.reasons.add(reason);
    return { node: this.sourceNode("unsupported_boundary", ast, reason), kind: "next" };
  }

  private sequence(statements: ts.NodeArray<ts.Statement>, next: Destination,
    loop: LoopTargets | null, depth: number): Destination {
    let head = next;
    for (let i = statements.length - 1; i >= 0; i--) {
      head = this.statement(statements[i], head, loop, depth);
    }
    return head;
  }

  private statement(ast: ts.Statement, next: Destination, loop: LoopTargets | null, depth: number): Destination {
    this.budget.visit();
    if (depth > MAX_STRUCTURED_DEPTH) throw new ExtractionStop("resource_limit");
    if (ts.isBlock(ast)) return this.sequence(ast.statements, next, loop, depth + 1);
    if (ts.isFunctionDeclaration(ast) || ts.isInterfaceDeclaration(ast) || ts.isTypeAliasDeclaration(ast)) return next;
    if (ts.isIfStatement(ast)) {
      const reason = expressionBoundary(ast.expression, this.budget);
      if (reason) return this.boundary(ast, reason);
      const condition = this.sourceNode("condition", ast.expression);
      const yes = this.statement(ast.thenStatement, next, loop, depth + 1);
      const no = ast.elseStatement ? this.statement(ast.elseStatement, next, loop, depth + 1) : next;
      this.connect(condition, yes.node, "true");
      this.connect(condition, no.node, "false");
      return { node: condition, kind: "next" };
    }
    if (ts.isWhileStatement(ast) || ts.isForStatement(ast)) {
      return this.loop(ast, next, depth);
    }
    if (ts.isReturnStatement(ast) || ts.isThrowStatement(ast)) {
      // Unlike return, throw requires an expression on the same line. TypeScript
      // may recover a missing expression without a parse diagnostic.
      if (ts.isThrowStatement(ast) && (!ast.expression || ast.expression.getWidth(this.source) === 0)) {
        return this.boundary(ast, "syntax_error");
      }
      const reason = ast.expression ? expressionBoundary(ast.expression, this.budget) : null;
      if (reason) return this.boundary(ast, reason);
      const isReturn = ts.isReturnStatement(ast);
      const node = this.sourceNode(isReturn ? "return" : "throw", ast);
      this.connect(node, isReturn ? this.normalExit : this.exceptionalExit, isReturn ? "return" : "throw");
      return { node, kind: "next" };
    }
    if (ts.isBreakStatement(ast) || ts.isContinueStatement(ast)) {
      if (ast.label || !loop) return this.boundary(ast, "unsupported_control_transfer");
      const isBreak = ts.isBreakStatement(ast);
      const node = this.sourceNode(isBreak ? "break" : "continue", ast);
      this.connect(node, isBreak ? loop.breakTo : loop.continueTo, isBreak ? "break" : "continue");
      return { node, kind: "next" };
    }
    if (ts.isTryStatement(ast)) return this.boundary(ast, "exception_handling");
    if (ts.isSwitchStatement(ast) || ts.isLabeledStatement(ast) || ts.isForInStatement(ast) ||
      ts.isForOfStatement(ast) || ts.isDoStatement(ast) || ts.isWithStatement(ast)) {
      return this.boundary(ast, "unsupported_control_transfer");
    }
    if (ts.isVariableStatement(ast) || ts.isExpressionStatement(ast) || ts.isEmptyStatement(ast)) {
      const reason = expressionBoundary(ast, this.budget);
      if (reason) return this.boundary(ast, reason);
      const node = this.sourceNode("statement", ast);
      this.flow(node, next);
      return { node, kind: "next" };
    }
    return this.boundary(ast, "unsupported_syntax");
  }

  private loop(ast: ts.WhileStatement | ts.ForStatement, next: Destination, depth: number): Destination {
    const traditional = ts.isForStatement(ast);
    const condition = traditional ? ast.condition : ast.expression;
    const initializer = traditional ? ast.initializer : undefined;
    const update = traditional ? ast.incrementor : undefined;
    for (const part of [initializer, condition, update]) {
      if (!part) continue;
      const reason = expressionBoundary(part, this.budget);
      // An uncertain header prevents modeling reliable iteration/continue targets.
      if (reason) return this.boundary(ast, reason);
    }
    const start = ast.getStart(this.source);
    const header = condition ? this.sourceNode("loop_header", condition) :
      this.addNode("loop_header", this.sourceIndex.range(start, start + 3), "for");
    const updateNode = update ? this.sourceNode("statement", update) : null;
    if (updateNode) this.connect(updateNode, header, "back");
    const continuation: Destination = updateNode ? { node: updateNode, kind: "next" } :
      { node: header, kind: "back" };
    const body = this.statement(ast.statement, continuation,
      { breakTo: next.node, continueTo: continuation.node }, depth + 1);
    // With no condition there is no false exit. Breaks may still leave this loop.
    this.connect(header, body.node, condition ? "true" : "next");
    if (condition) this.connect(header, next.node, "false");
    if (!initializer) return { node: header, kind: "next" };
    const initial = this.sourceNode("statement", initializer);
    this.connect(initial, header, "next");
    return { node: initial, kind: "next" };
  }

  build(body: ts.ConciseBody): LogicFunctionResult {
    const next: Destination = { node: this.normalExit, kind: "next" };
    let first: Destination;
    if (ts.isBlock(body)) {
      first = this.sequence(body.statements, next, null, 0);
    } else {
      const reason = expressionBoundary(body, this.budget);
      if (reason) first = this.boundary(body, reason);
      else {
        const node = this.sourceNode("return", body);
        this.connect(node, this.normalExit, "return");
        first = { node, kind: "next" };
      }
    }
    this.connect(this.entry, first.node, "next");
    // Stable source order. Synthetic nodes retain their fixed initial order.
    const ordered = this.nodes.slice().sort((a, b) =>
      (a.range?.start.offset ?? -1) - (b.range?.start.offset ?? -1));
    const mapped = new Map<DraftNode, LogicNode>();
    const adjacency = new Map<DraftNode, DraftNode[]>();
    for (const edge of this.edges) {
      const list = adjacency.get(edge.from) ?? [];
      list.push(edge.to);
      adjacency.set(edge.from, list);
    }
    const reachable = new Set<DraftNode>();
    const pending = [this.entry];
    while (pending.length) {
      const node = pending.pop()!;
      if (reachable.has(node)) continue;
      reachable.add(node);
      for (const target of adjacency.get(node) ?? []) pending.push(target);
    }
    const nodes = ordered.map((draft, ordinal) => {
      const node: LogicNode = { ...draft, ordinal, id: "", reachable: reachable.has(draft) };
      node.id = nodeId(this.key, node);
      mapped.set(draft, node);
      return node;
    });
    const edges = this.edges.slice().sort((a, b) =>
      mapped.get(a.from)!.ordinal - mapped.get(b.from)!.ordinal).map((draft, ordinal) => {
      const edge: LogicEdge = { id: "", ordinal, kind: draft.kind,
        from: mapped.get(draft.from)!.id, to: mapped.get(draft.to)!.id };
      edge.id = edgeId(this.key, edge);
      return edge;
    });
    const graph: LogicGraph = { id: this.key, nodes, edges };
    const reasons = LOGIC_REASONS.filter(reason => this.reasons.has(reason));
    return reasons.length ? { file: this.file, definition: this.definition, coverage: "partial", reasons, graph } :
      { file: this.file, definition: this.definition, coverage: "complete", reasons: [], graph };
  }
}

function unsupported(file: LogicFileIdentity, definition: LogicFunctionDefinition, reason: LogicReason): LogicFunctionResult {
  // A bodyless declaration always carries its required declaration reason too.
  const reasons: LogicReason[] = definition.body === null && reason !== "declaration_without_body" ?
    ["declaration_without_body", reason] : [reason];
  return { file, definition, coverage: "unsupported", reasons, graph: null };
}

/** Syntax-only extraction over one caller-supplied, snapshot-pinned source. No compiler program or module host. */
export function extractTypeScriptLogic(file: LogicFileIdentity, sourceText: string,
  options: { timeoutMs?: number; maxAstNodes?: number } = {}): TypeScriptLogicFileResult {
  const timeoutMs = options.timeoutMs ?? LOGIC_LIMITS.elapsedMsPerFile;
  const maxAstNodes = options.maxAstNodes ?? LOGIC_LIMITS.astNodesPerFile;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LOGIC_LIMITS.elapsedMsPerFile ||
      !Number.isSafeInteger(maxAstNodes) || maxAstNodes < 1 || maxAstNodes > LOGIC_LIMITS.astNodesPerFile) throw new RangeError("Invalid logic parser budget.");
  const budget = new FileBudget(timeoutMs, maxAstNodes);
  const functions: LogicFunctionResult[] = [];
  const reasons = new Set<LogicReason>();
  let sourceBytes = 0;
  const finish = (): TypeScriptLogicFileResult => {
    const elapsedMs = Math.ceil(performance.now() - budget.started);
    if (elapsedMs >= timeoutMs) reasons.add("parser_timeout");
    return {
      coverage: reasons.size === 0 ? "complete" : functions.some(result => result.graph !== null) ? "partial" : "unsupported",
      reasons: LOGIC_REASONS.filter(reason => reasons.has(reason)),
      functions,
      usage: { sourceBytes, astNodesVisited: budget.visited, functions: functions.length, elapsedMs },
    };
  };
  if (typeof sourceText !== "string" || sourceText.length > LOGIC_LIMITS.sourceBytesPerFile ||
    Buffer.byteLength(sourceText, "utf8") > LOGIC_LIMITS.sourceBytesPerFile) {
    reasons.add("resource_limit");
    return finish();
  }
  if (!sourceText.isWellFormed()) {
    reasons.add("syntax_error");
    return finish();
  }
  sourceBytes = Buffer.byteLength(sourceText, "utf8");
  validateLogicFileIdentity(file, sourceText);
  const extension = /\.(js|jsx|ts|tsx)$/i.exec(file.relativePath)?.[1].toLowerCase();
  if (!extension || !Object.hasOwn(scriptKinds, extension) ||
    file.language !== (extension === "js" || extension === "jsx" ? "javascript" : "typescript") ||
    file.extractorVersion !== TYPESCRIPT_LOGIC_EXTRACTOR_VERSION) {
    throw new Error("unsupported_extractor_input");
  }
  const index = new LogicSourceIndex(sourceText);
  let source: ts.SourceFile;
  try {
    budget.check();
    source = ts.createSourceFile(file.relativePath, sourceText, ts.ScriptTarget.Latest, true,
      scriptKinds[extension as keyof typeof scriptKinds]);
    budget.check();
  } catch (error) {
    reasons.add(error instanceof ExtractionStop ? error.reason : "parser_failure");
    return finish();
  }
  // The pinned compiler exposes parseDiagnostics on the syntax tree; no semantic checking is requested.
  const malformed = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length > 0;
  if (malformed) {
    reasons.add("syntax_error");
    return finish();
  }
  const discovered: Array<{ node: FunctionNode; definition: LogicFunctionDefinition; boundName: ts.Identifier | undefined }> = [];
  try {
    walk(source, budget, node => {
      if (isFunction(node)) {
        if (discovered.length >= LOGIC_LIMITS.functionsPerFile) throw new ExtractionStop("resource_limit");
        const boundName = variableName(node, budget);
        discovered.push({ node, definition: definitionFor(node, file, source, index, boundName), boundName });
      }
      return true;
    });
  } catch (error) {
    if (!(error instanceof ExtractionStop)) throw error;
    reasons.add(error.reason);
  }
  for (const { node, definition, boundName } of discovered) {
    let result: LogicFunctionResult;
    try {
      budget.check();
      const reason = unsupportedFunction(node, boundName, budget);
      result = reason ? unsupported(file, definition, reason) :
        new FunctionGraph(file, definition, source, index, budget).build(functionBody(node)!);
      result = validateLogicResult(result, sourceText);
      budget.check();
    } catch (error) {
      if (!(error instanceof ExtractionStop)) throw error;
      result = validateLogicResult(unsupported(file, definition, error.reason), sourceText);
    }
    for (const reason of result.reasons) reasons.add(reason);
    functions.push(result);
    if (result.coverage !== "complete" && result.reasons.includes("parser_timeout")) break;
  }
  return finish();
}
