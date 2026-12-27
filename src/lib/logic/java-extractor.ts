import {
  LOGIC_EDGE_KINDS, LOGIC_LIMITS, LOGIC_NODE_KINDS, LOGIC_REASONS, type LogicEdge, type LogicFileIdentity,
  type LogicFileUsage, type LogicFunctionDefinition, type LogicFunctionResult, type LogicGraph, type LogicNode,
  type LogicRange, type LogicReason,
} from "./contracts";
import { edgeId, graphId, nodeId } from "./identity";
import { LogicSourceIndex } from "./source-ranges";
import { validateLogicFileIdentity, validateLogicFileUsage, validateLogicResult } from "./validation";
import { normalizeJavaSyntaxResult, type JavaSyntaxDiagnostic, type JavaSyntaxReason } from "./java-parser";
import { parseJavaRaw } from "./java-parser-client.cjs";
import { JAVA_LIMITS } from "./java-parser-limits.cjs";

export const JAVA_LOGIC_EXTRACTOR_VERSION = "java-wasm-0.27.3-java-0.23.5-cfg-1";
export type JavaLogicReason = LogicReason | JavaSyntaxReason;

export interface JavaLogicFileResult {
  coverage: "complete" | "partial" | "unsupported";
  reasons: JavaLogicReason[];
  functions: LogicFunctionResult[];
  diagnostics: JavaSyntaxDiagnostic[];
  usage: LogicFileUsage;
}

function shape(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function member<T extends string>(value: unknown, members: readonly T[]): value is T {
  return typeof value === "string" && members.some(item => item === value);
}

function boundedInteger(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function range(span: unknown, index: LogicSourceIndex): LogicRange {
  if (!Array.isArray(span) || span.length !== 2 || !boundedInteger(span[0], LOGIC_LIMITS.sourceBytesPerFile) ||
      !boundedInteger(span[1], LOGIC_LIMITS.sourceBytesPerFile) || span[0] >= span[1]) throw new Error("invalid_source_range");
  try { return index.range(span[0], span[1]); } catch { throw new Error("invalid_source_range"); }
}

function label(source: string, range: LogicRange): string {
  let end = Math.min(range.end.offset, range.start.offset + LOGIC_LIMITS.labelLength);
  const last = source.charCodeAt(end - 1);
  if (end < range.end.offset && last >= 0xd800 && last <= 0xdbff) end--;
  return source.slice(range.start.offset, end);
}

const SYNTHETIC_LABELS = { entry: "Entry", normal_exit: "Normal exit", exceptional_exit: "Exceptional exit" };

function normalizeGraph(raw: unknown, definition: LogicFunctionDefinition, source: string, index: LogicSourceIndex): LogicGraph {
  if (!shape(raw, ["nodes", "edges"]) || !Array.isArray(raw.nodes) || raw.nodes.length > LOGIC_LIMITS.nodesPerFunction ||
      !Array.isArray(raw.edges) || raw.edges.length > LOGIC_LIMITS.edgesPerFunction) throw new Error("parser_failure");
  const key = graphId(definition.id);
  const nodes: LogicNode[] = raw.nodes.map((item, ordinal) => {
    if (!shape(item, ["kind", "span", "reason"]) || !member(item.kind, LOGIC_NODE_KINDS) ||
        !(item.reason === null || member(item.reason, LOGIC_REASONS))) throw new Error("parser_failure");
    const sourceRange = item.span === null ? null : range(item.span, index);
    const synthetic = member(item.kind, ["entry", "normal_exit", "exceptional_exit"] as const);
    if (synthetic !== (sourceRange === null)) throw new Error("invalid_source_range");
    if (sourceRange && (!definition.body || sourceRange.start.offset < definition.body.start.offset ||
        sourceRange.end.offset > definition.body.end.offset)) throw new Error("invalid_source_range");
    const node: LogicNode = { id: "", ordinal, kind: item.kind, range: sourceRange,
      label: sourceRange ? label(source, sourceRange) : SYNTHETIC_LABELS[item.kind as keyof typeof SYNTHETIC_LABELS],
      reason: item.reason, reachable: false };
    node.id = nodeId(key, node);
    return node;
  });
  const adjacency = nodes.map(() => [] as number[]);
  const edges: LogicEdge[] = raw.edges.map((item, ordinal) => {
    if (!shape(item, ["kind", "from", "to"]) || !member(item.kind, LOGIC_EDGE_KINDS) ||
        !boundedInteger(item.from, nodes.length - 1) || !boundedInteger(item.to, nodes.length - 1)) throw new Error("parser_failure");
    adjacency[item.from].push(item.to);
    const edge: LogicEdge = { id: "", ordinal, kind: item.kind, from: nodes[item.from].id, to: nodes[item.to].id };
    edge.id = edgeId(key, edge);
    return edge;
  });
  const entry = nodes.findIndex(node => node.kind === "entry");
  if (entry < 0) throw new Error("parser_failure");
  const pending = [entry];
  while (pending.length) {
    const current = pending.pop()!;
    if (nodes[current].reachable) continue;
    nodes[current].reachable = true;
    for (const target of adjacency[current]) pending.push(target);
  }
  return { id: key, nodes, edges };
}

function failure(reason: JavaLogicReason, sourceBytes: number, astNodesVisited: number, elapsedMs: number,
  diagnostics: JavaSyntaxDiagnostic[] = []): JavaLogicFileResult {
  return { coverage: "unsupported", reasons: [reason], functions: [], diagnostics,
    usage: { sourceBytes, astNodesVisited, functions: 0, elapsedMs } };
}

function validateJavaLogicIdentity(file: LogicFileIdentity, source: string): void {
  validateLogicFileIdentity(file, source);
  if (file.language !== "java" || !/\.java$/i.test(file.relativePath) || file.extractorVersion !== JAVA_LOGIC_EXTRACTOR_VERSION) {
    throw new Error("unsupported_extractor_input");
  }
}

/** Parent-side trust boundary. Reuse syntax evidence validation, then M11 graph validation. */
export function normalizeJavaCfgResult(raw: unknown, file: LogicFileIdentity, source: string, elapsedMs: number): JavaLogicFileResult {
  validateJavaLogicIdentity(file, source);
  const sourceBytes = Buffer.byteLength(source, "utf8");
  const rejected = (reason: JavaLogicReason, visited = 0) => failure(reason, sourceBytes, visited, elapsedMs);
  if (shape(raw, ["reason", "declarations", "diagnostics", "astNodesVisited"]) && raw.reason !== null) {
    const syntax = normalizeJavaSyntaxResult(raw, file, source, elapsedMs);
    return failure(syntax.reason ?? "parser_failure", sourceBytes, syntax.usage.astNodesVisited, elapsedMs, syntax.diagnostics);
  }
  if (!shape(raw, ["reason", "declarations", "diagnostics", "astNodesVisited", "coverageReasons"]) || raw.reason !== null ||
      !Array.isArray(raw.declarations) || raw.declarations.length > LOGIC_LIMITS.functionsPerFile ||
      !Array.isArray(raw.coverageReasons) || raw.coverageReasons.length > 1 ||
      (raw.coverageReasons.length === 1 && raw.coverageReasons[0] !== "unsupported_syntax") ||
      !boundedInteger(raw.astNodesVisited, LOGIC_LIMITS.astNodesPerFile)) return rejected("parser_failure");
  const visited = raw.astNodesVisited;
  try {
    if (bytes(raw) > JAVA_LIMITS.resultBytes) return rejected("resource_limit", visited);
    const records: Array<{ syntax: Record<string, unknown>; reasons: LogicReason[]; graph: unknown }> = [];
    for (const declaration of raw.declarations) {
      if (!shape(declaration, ["kind", "span", "name", "body", "parameters", "reasons", "graph"]) ||
          !member(declaration.kind, ["method", "constructor"] as const) || !Array.isArray(declaration.reasons) ||
          declaration.reasons.length > LOGIC_REASONS.length ||
          !Array.from(declaration.reasons).every(reason => member(reason, LOGIC_REASONS)) ||
          new Set(declaration.reasons).size !== declaration.reasons.length) return rejected("parser_failure", visited);
      const { reasons, graph, ...syntax } = declaration;
      records.push({ syntax, reasons, graph });
    }
    const syntax = normalizeJavaSyntaxResult({ reason: null, declarations: records.map(record => record.syntax),
      diagnostics: raw.diagnostics, astNodesVisited: visited }, file, source, elapsedMs);
    if (syntax.reason !== null) return rejected(syntax.reason, visited);
    const index = new LogicSourceIndex(source);
    const functions: LogicFunctionResult[] = [];
    const reasons = new Set<JavaLogicReason>(raw.coverageReasons);
    let retainedBytes = 512;
    for (let ordinal = 0; ordinal < records.length; ordinal++) {
      const definition = syntax.declarations[ordinal].definition;
      if (!definition) return rejected("parser_failure", visited);
      const record = records[ordinal];
      const functionReasons = LOGIC_REASONS.filter(reason => record.reasons.includes(reason));
      let candidate: unknown;
      if (record.graph === null) candidate = { file, definition, coverage: "unsupported", reasons: functionReasons, graph: null };
      else {
        const graph = normalizeGraph(record.graph, definition, source, index);
        candidate = { file, definition, coverage: functionReasons.length ? "partial" : "complete", reasons: functionReasons, graph };
        if (bytes(candidate) > LOGIC_LIMITS.responseBytesPerFunction) {
          candidate = { file, definition, coverage: "unsupported", reasons: ["resource_limit"], graph: null };
        }
      }
      const result = validateLogicResult(candidate, source);
      retainedBytes += bytes(result) + 1;
      if (retainedBytes > JAVA_LIMITS.resultBytes) return rejected("resource_limit", visited);
      functions.push(result);
      for (const reason of result.reasons) reasons.add(reason);
    }
    const result: JavaLogicFileResult = { coverage: reasons.size === 0 ? "complete" : functions.some(fn => fn.graph) ? "partial" : "unsupported",
      reasons: [...reasons], functions, diagnostics: [],
      usage: { sourceBytes, astNodesVisited: visited, functions: functions.length, elapsedMs } };
    return bytes(result) <= JAVA_LIMITS.resultBytes ? result : rejected("resource_limit", visited);
  } catch (error) {
    return rejected(error instanceof Error && error.message === "invalid_source_range" ? "invalid_source_range" : "parser_failure", visited);
  }
}

/** Versioned Java CFG extraction over a single immutable source, using the existing isolated WASM worker. */
export async function extractJavaLogic(file: LogicFileIdentity, source: string,
  options: { signal?: AbortSignal; timeoutMs?: number; maxAstNodes?: number } = {}): Promise<JavaLogicFileResult> {
  const started = performance.now();
  const elapsed = () => Math.ceil(performance.now() - started);
  const timeout = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.min(LOGIC_LIMITS.elapsedMsPerFile, options.timeoutMs)) : LOGIC_LIMITS.elapsedMsPerFile;
  if (typeof source !== "string" || source.length > LOGIC_LIMITS.sourceBytesPerFile ||
      Buffer.byteLength(source, "utf8") > LOGIC_LIMITS.sourceBytesPerFile) return failure("resource_limit", 0, 0, elapsed());
  if (!source.isWellFormed() || source.includes("\0")) return failure("syntax_error", 0, 0, elapsed());
  validateJavaLogicIdentity(file, source);
  // Bind the validated request scope before the asynchronous worker boundary.
  const scopedFile = { ...file };
  const sourceBytes = Buffer.byteLength(source, "utf8");
  const remaining = timeout - (performance.now() - started);
  if (remaining <= 0) return failure("parser_timeout", sourceBytes, 0, elapsed());
  let raw: unknown;
  try { raw = await parseJavaRaw(source, { mode: "cfg", signal: options.signal, timeoutMs: remaining, maxAstNodes: options.maxAstNodes }); }
  catch { return failure("parser_unavailable", sourceBytes, 0, elapsed()); }
  const result = normalizeJavaCfgResult(raw, scopedFile, source, elapsed());
  result.usage.elapsedMs = elapsed();
  const stopped = options.signal?.aborted ? "parser_cancelled" : performance.now() - started >= timeout ? "parser_timeout" : null;
  if (stopped) return failure(stopped, sourceBytes, result.usage.astNodesVisited, elapsed());
  validateLogicFileUsage(result.usage);
  return result;
}
