import { createHash } from "node:crypto";
import { isSafeRelativePosixPath } from "../indexing/file-selection";
import {
  LOGIC_EDGE_KINDS, LOGIC_LIMITS, LOGIC_NODE_KINDS, LOGIC_REASONS, LOGIC_SCHEMA_VERSION,
  type LogicEdge, type LogicFileIdentity, type LogicFileUsage, type LogicFunctionResult,
  type LogicNode, type LogicRange, type LogicReason, type LogicRunUsage,
} from "./contracts";
import { edgeId, functionId, graphId, nodeId } from "./identity";
import { LogicSourceIndex } from "./source-ranges";

function requireValid(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}

function shape(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  requireValid(value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null), "invalid_shape");
  const ownKeys = Reflect.ownKeys(value);
  requireValid(ownKeys.length === keys.length && keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable && "value" in descriptor;
  }), "invalid_shape");
}

function boundedArray(value: unknown, maximum: number): asserts value is unknown[] {
  requireValid(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype &&
    value.length <= maximum && Reflect.ownKeys(value).length === value.length + 1, "invalid_array_or_limit");
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    requireValid(descriptor?.enumerable && "value" in descriptor, "invalid_array");
  }
}

function text(value: unknown, maximum: number, allowEmpty = false): value is string {
  return typeof value === "string" && value.length <= maximum &&
    (allowEmpty || value.length > 0) && value.isWellFormed() && !value.includes("\0");
}

function number(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function member<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === "string" && options.some(option => option === value);
}

function hash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function validateLogicFileIdentity(value: unknown, source: string): asserts value is LogicFileIdentity {
  requireValid(typeof source === "string" && source.length <= LOGIC_LIMITS.sourceBytesPerFile &&
    source.isWellFormed() && Buffer.byteLength(source, "utf8") <= LOGIC_LIMITS.sourceBytesPerFile,
  "invalid_or_oversized_source");
  shape(value, ["repositoryId", "snapshotId", "logicRunId", "fileId", "relativePath",
    "contentSha256", "language", "schemaVersion", "extractorVersion"]);
  for (const key of ["repositoryId", "snapshotId", "logicRunId", "fileId", "extractorVersion"]) {
    requireValid(text(value[key], LOGIC_LIMITS.identityLength), "invalid_file_identity");
  }
  requireValid(text(value.relativePath, LOGIC_LIMITS.pathLength) &&
    isSafeRelativePosixPath(value.relativePath), "invalid_relative_path");
  requireValid(member(value.language, ["javascript", "typescript", "java"]) &&
    value.schemaVersion === LOGIC_SCHEMA_VERSION, "unsupported_version_or_language");
  requireValid(hash(value.contentSha256) && value.contentSha256 === createHash("sha256").update(source, "utf8").digest("hex"),
    "source_hash_mismatch");
}

function validateRange(value: unknown, source: LogicSourceIndex): asserts value is LogicRange {
  shape(value, ["start", "end"]);
  for (const position of [value.start, value.end]) {
    shape(position, ["offset", "line", "column"]);
    requireValid(number(position.offset, LOGIC_LIMITS.sourceBytesPerFile) &&
      number(position.line, LOGIC_LIMITS.sourceBytesPerFile + 1) &&
      number(position.column, LOGIC_LIMITS.sourceBytesPerFile + 1), "invalid_source_coordinates");
  }
  source.validate(value as unknown as LogicRange);
}

function contains(outer: LogicRange, inner: LogicRange): boolean {
  return outer.start.offset <= inner.start.offset && inner.end.offset <= outer.end.offset;
}

function validateDefinition(value: unknown, file: LogicFileIdentity, source: LogicSourceIndex) {
  shape(value, ["id", "name", "declaration", "body"]);
  requireValid(hash(value.id) && (value.name === null || text(value.name, LOGIC_LIMITS.labelLength)), "invalid_definition");
  validateRange(value.declaration, source);
  requireValid(value.declaration.start.offset < value.declaration.end.offset, "empty_declaration");
  if (value.body !== null) {
    validateRange(value.body, source);
    requireValid(contains(value.declaration, value.body), "body_outside_declaration");
  }
  requireValid(value.id === functionId(file, { declaration: value.declaration, body: value.body }), "invalid_function_id");
  return { id: value.id, name: value.name, declaration: value.declaration, body: value.body };
}

const syntheticKinds = ["entry", "normal_exit", "exceptional_exit"] as const;

function validateNode(value: unknown, ordinal: number, key: string, body: LogicRange, source: LogicSourceIndex): LogicNode {
  shape(value, ["id", "ordinal", "kind", "range", "label", "reachable", "reason"]);
  requireValid(value.ordinal === ordinal && member(value.kind, LOGIC_NODE_KINDS) &&
    text(value.label, LOGIC_LIMITS.labelLength, true) && typeof value.reachable === "boolean" && hash(value.id),
  "invalid_node");
  if (member(value.kind, syntheticKinds)) {
    requireValid(value.range === null, "synthetic_source_range");
  } else {
    validateRange(value.range, source);
    requireValid(contains(body, value.range), "node_outside_body");
    requireValid(value.kind === "unsupported_boundary" || value.range.start.offset < value.range.end.offset,
      "empty_node_range");
  }
  requireValid(value.kind === "unsupported_boundary" ? member(value.reason, LOGIC_REASONS) : value.reason === null,
    "invalid_boundary_reason");
  const node = value as unknown as LogicNode;
  requireValid(node.id === nodeId(key, node), "invalid_node_id");
  return node;
}

function validateEdge(value: unknown, ordinal: number, key: string, nodes: Map<string, LogicNode>): LogicEdge {
  shape(value, ["id", "ordinal", "kind", "from", "to"]);
  requireValid(value.ordinal === ordinal && member(value.kind, LOGIC_EDGE_KINDS) &&
    hash(value.id) && hash(value.from) && hash(value.to), "invalid_edge");
  requireValid(nodes.has(value.from) && nodes.has(value.to), "unknown_edge_endpoint");
  const edge = value as unknown as LogicEdge;
  requireValid(edge.id === edgeId(key, edge), "invalid_edge_id");
  return edge;
}

function validateOutgoing(node: LogicNode, outgoing: LogicEdge[], nodes: Map<string, LogicNode>): void {
  for (const edge of outgoing) {
    const target = nodes.get(edge.to)!;
    requireValid(target.kind !== "entry", "edge_into_entry");
    requireValid(target.kind !== "exceptional_exit" || edge.kind === "throw", "invalid_exceptional_exit_edge");
    requireValid(edge.kind !== "unknown" || target.kind === "unsupported_boundary", "fabricated_unknown_target");
    requireValid(edge.kind !== "back" || target.kind === "loop_header", "invalid_back_target");
    requireValid(edge.kind !== "continue" || ["loop_header", "statement"].includes(target.kind), "invalid_continue_target");
  }
  const only = (kind: LogicEdge["kind"]) => outgoing.length === 1 && outgoing[0].kind === kind;
  const branch = outgoing.length === 2 && outgoing.some(edge => edge.kind === "true") &&
    outgoing.some(edge => edge.kind === "false");
  let valid: boolean;
  switch (node.kind) {
    case "normal_exit":
    case "exceptional_exit":
    case "unsupported_boundary":
      valid = outgoing.length === 0; break;
    case "return":
      valid = only("return") && nodes.get(outgoing[0].to)!.kind === "normal_exit"; break;
    case "throw":
      valid = only("throw") && nodes.get(outgoing[0].to)!.kind === "exceptional_exit"; break;
    case "break":
      valid = only("break"); break;
    case "continue":
      valid = only("continue"); break;
    case "condition":
      valid = branch; break;
    case "loop_header":
      valid = branch || only("next"); break;
    case "entry":
      valid = only("next"); break;
    case "statement":
      valid = only("next") || only("back") || only("unknown"); break;
  }
  requireValid(valid, "invalid_terminal_or_branch_flow");
}

/** Structured cycles must pass through a loop header. */
function validateCycles(nodes: Map<string, LogicNode>, outgoing: Map<string, LogicEdge[]>): void {
  const visited = new Set<string>();
  const active = new Set<string>();
  function visit(id: string): void {
    if (nodes.get(id)!.kind === "loop_header" || visited.has(id)) return;
    requireValid(!active.has(id), "cycle_without_loop_header");
    active.add(id);
    for (const edge of outgoing.get(id) ?? []) visit(edge.to);
    active.delete(id);
    visited.add(id);
  }
  for (const id of nodes.keys()) visit(id);
}

function validateGraph(value: unknown, definitionId: string, body: LogicRange, source: LogicSourceIndex,
  coverage: "complete" | "partial", reasons: LogicReason[]): void {
  shape(value, ["id", "nodes", "edges"]);
  const key = graphId(definitionId);
  requireValid(value.id === key, "invalid_graph_id");
  boundedArray(value.nodes, LOGIC_LIMITS.nodesPerFunction);
  boundedArray(value.edges, LOGIC_LIMITS.edgesPerFunction);
  const nodes = new Map<string, LogicNode>();
  let lastSourceStart = -1;
  for (const [ordinal, candidate] of value.nodes.entries()) {
    const node = validateNode(candidate, ordinal, key, body, source);
    requireValid(!nodes.has(node.id), "duplicate_node_id");
    if (node.range !== null) {
      requireValid(node.range.start.offset >= lastSourceStart, "invalid_node_source_order");
      lastSourceStart = node.range.start.offset;
    }
    nodes.set(node.id, node);
  }
  const entries = [...nodes.values()].filter(node => node.kind === "entry");
  for (const kind of syntheticKinds) {
    requireValid([...nodes.values()].filter(node => node.kind === kind).length === 1, "invalid_entry_or_exit_count");
  }
  const boundaries = [...nodes.values()].filter(node => node.kind === "unsupported_boundary");
  requireValid(coverage === "partial" ? boundaries.length > 0 && boundaries.every(node => reasons.includes(node.reason!)) :
    boundaries.length === 0, "invalid_coverage_boundary");
  const edges = new Set<string>();
  const transitions = new Set<string>();
  const outgoing = new Map<string, LogicEdge[]>();
  for (const [ordinal, candidate] of value.edges.entries()) {
    const edge = validateEdge(candidate, ordinal, key, nodes);
    const transition = edge.from + edge.to + edge.kind;
    requireValid(!edges.has(edge.id) && !transitions.has(transition), "duplicate_edge");
    edges.add(edge.id);
    transitions.add(transition);
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  for (const node of nodes.values()) validateOutgoing(node, outgoing.get(node.id) ?? [], nodes);
  validateCycles(nodes, outgoing);
  const hasLoop = [...nodes.values()].some(node => node.kind === "loop_header");
  for (const node of nodes.values()) {
    if (node.kind !== "break" && node.kind !== "continue") continue;
    requireValid(hasLoop, "control_transfer_without_loop");
    if (node.kind === "continue") {
      // A for-update sequence must return to a loop header or explicitly stop at an unknown boundary.
      let target = nodes.get(outgoing.get(node.id)![0].to)!;
      while (target.kind === "statement") {
        target = nodes.get(outgoing.get(target.id)![0].to)!;
      }
      requireValid(target.kind === "loop_header" || target.kind === "unsupported_boundary", "invalid_continue_path");
    }
  }
  const reachable = new Set<string>();
  const pending = [entries[0].id];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    for (const edge of outgoing.get(current) ?? []) pending.push(edge.to);
  }
  requireValid([...nodes.values()].every(node => node.reachable === reachable.has(node.id)), "invalid_reachability");
}

/** Validates an untrusted, JSON-shaped per-function result before returning its typed representation. */
export function validateLogicResult(value: unknown, sourceText: string): LogicFunctionResult {
  const source = new LogicSourceIndex(sourceText);
  shape(value, ["file", "definition", "coverage", "reasons", "graph"]);
  validateLogicFileIdentity(value.file, sourceText);
  const definition = validateDefinition(value.definition, value.file, source);
  requireValid(member(value.coverage, ["complete", "partial", "unsupported"]), "invalid_coverage");
  boundedArray(value.reasons, LOGIC_REASONS.length);
  const reasons: LogicReason[] = [];
  for (const reason of value.reasons) {
    requireValid(member(reason, LOGIC_REASONS) && !reasons.includes(reason), "invalid_coverage_reason");
    reasons.push(reason);
  }
  requireValid((value.coverage === "complete") === (reasons.length === 0), "invalid_coverage_reasons");
  if (definition.body === null) {
    requireValid(value.coverage === "unsupported" && reasons.includes("declaration_without_body"), "missing_function_body");
  } else {
    requireValid(!reasons.includes("declaration_without_body"), "unexpected_declaration_reason");
  }
  if (value.coverage === "unsupported") {
    requireValid(value.graph === null, "unsupported_graph");
  } else {
    requireValid(definition.body !== null, "missing_function_body");
    validateGraph(value.graph, definition.id, definition.body, source, value.coverage, reasons);
  }
  requireValid(Buffer.byteLength(JSON.stringify(value), "utf8") <= LOGIC_LIMITS.responseBytesPerFunction, "result_size_limit");
  return value as unknown as LogicFunctionResult;
}

function validateUsage(value: unknown, limits: Record<string, number>): void {
  shape(value, Object.keys(limits));
  for (const [key, maximum] of Object.entries(limits)) {
    requireValid(number(value[key], maximum), "resource_limit");
  }
}

export function validateLogicFileUsage(value: LogicFileUsage): void {
  validateUsage(value, {
    sourceBytes: LOGIC_LIMITS.sourceBytesPerFile, astNodesVisited: LOGIC_LIMITS.astNodesPerFile,
    functions: LOGIC_LIMITS.functionsPerFile, elapsedMs: LOGIC_LIMITS.elapsedMsPerFile,
  });
}

export function validateLogicRunUsage(value: LogicRunUsage): void {
  validateUsage(value, {
    files: LOGIC_LIMITS.filesPerRun, sourceBytes: LOGIC_LIMITS.sourceBytesPerRun,
    astNodesVisited: LOGIC_LIMITS.astNodesPerRun, functions: LOGIC_LIMITS.functionsPerRun,
    elapsedMs: LOGIC_LIMITS.elapsedMsPerRun, resultBytes: LOGIC_LIMITS.resultBytesPerRun,
  });
  requireValid(value.sourceBytes <= value.files * LOGIC_LIMITS.sourceBytesPerFile &&
    value.astNodesVisited <= value.files * LOGIC_LIMITS.astNodesPerFile &&
    value.functions <= value.files * LOGIC_LIMITS.functionsPerFile &&
    (value.functions > 0 || value.resultBytes === 0), "inconsistent_resource_usage");
}
