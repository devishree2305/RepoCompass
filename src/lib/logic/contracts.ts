/** Independent static logic schema. Extractor versions are separate. */
export const LOGIC_SCHEMA_VERSION = "1";

export const LOGIC_LIMITS = Object.freeze({
  activeRuns: 1, activeParsers: 1,
  filesPerRun: 100, sourceBytesPerRun: 5 * 1024 * 1024, sourceBytesPerFile: 256 * 1024,
  astNodesPerFile: 200_000, astNodesPerRun: 2_000_000,
  functionsPerFile: 25, functionsPerRun: 500,
  nodesPerFunction: 100, edgesPerFunction: 200, callSitesPerFunction: 25,
  resultBytesPerRun: 2 * 1024 * 1024, responseBytesPerFunction: 64 * 1024,
  elapsedMsPerRun: 60_000, elapsedMsPerFile: 2_500,
  traceDepth: 4, traceFunctions: 50, traceLinks: 100,
  identityLength: 128, pathLength: 1024, labelLength: 256,
} as const);

export type LogicLanguage = "javascript" | "typescript" | "java";

export interface LogicFileIdentity {
  repositoryId: string;
  snapshotId: string;
  logicRunId: string;
  fileId: string;
  relativePath: string;
  contentSha256: string;
  language: LogicLanguage;
  schemaVersion: typeof LOGIC_SCHEMA_VERSION;
  extractorVersion: string;
}

export interface LogicPosition {
  /** Zero-based UTF-16 code-unit offset; line and column are one-based. */
  offset: number;
  line: number;
  column: number;
}

export interface LogicRange {
  start: LogicPosition;
  /** Exclusive end. */
  end: LogicPosition;
}

export interface LogicFunctionDefinition {
  id: string;
  name: string | null;
  declaration: LogicRange;
  /** Null for a declaration without a body. */
  body: LogicRange | null;
}

export const LOGIC_REASONS = [
  "unsupported_syntax", "unsupported_control_transfer", "exception_handling",
  "async_or_generator", "syntax_error", "declaration_without_body", "unresolved_target",
  "ambiguous_target", "resource_limit", "parser_failure", "parser_timeout",
] as const;
export type LogicReason = (typeof LOGIC_REASONS)[number];

export const LOGIC_NODE_KINDS = [
  "entry", "normal_exit", "exceptional_exit", "statement", "condition", "loop_header",
  "return", "throw", "break", "continue", "unsupported_boundary",
] as const;
export type LogicNodeKind = (typeof LOGIC_NODE_KINDS)[number];

export const LOGIC_EDGE_KINDS = [
  "next", "true", "false", "back", "break", "continue", "return", "throw", "unknown",
] as const;
export type LogicEdgeKind = (typeof LOGIC_EDGE_KINDS)[number];

export interface LogicNode {
  id: string;
  ordinal: number;
  kind: LogicNodeKind;
  range: LogicRange | null;
  label: string;
  reachable: boolean;
  /** Required on an unsupported boundary; otherwise null. */
  reason: LogicReason | null;
}

export interface LogicEdge {
  id: string;
  ordinal: number;
  kind: LogicEdgeKind;
  from: string;
  to: string;
}

export interface LogicGraph {
  id: string;
  nodes: LogicNode[];
  edges: LogicEdge[];
}

/** A complete graph can still have unreachable normal or exceptional exits. */
export type LogicFunctionResult = {
  file: LogicFileIdentity;
  definition: LogicFunctionDefinition;
} & (
  | { coverage: "complete"; reasons: []; graph: LogicGraph }
  | { coverage: "partial"; reasons: LogicReason[]; graph: LogicGraph }
  | { coverage: "unsupported"; reasons: LogicReason[]; graph: null }
);

/** Observed usage for an accepted file or run; overflow rejects the candidate. */
export interface LogicFileUsage {
  sourceBytes: number;
  astNodesVisited: number;
  functions: number;
  elapsedMs: number;
}

export interface LogicRunUsage extends LogicFileUsage {
  files: number;
  resultBytes: number;
}
