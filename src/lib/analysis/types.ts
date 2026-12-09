export type ParserLanguage = "javascript" | "typescript";
export type ParserScriptKind = "js" | "jsx" | "ts" | "tsx";

export interface SourcePosition {
  /** Zero-based UTF-16 code-unit offset. */
  offset: number;
  /** One-based line and column; columns count UTF-16 code units. */
  line: number;
  column: number;
}

export interface SourceRange {
  start: SourcePosition;
  /** Exclusive end position. */
  end: SourcePosition;
}

export interface SyntacticDeclaration {
  kind: "function" | "class" | "interface" | "type" | "enum" | "variable";
  name: string;
  range: SourceRange;
}

export interface SyntacticModuleReference {
  kind: "import" | "re-export" | "dynamic-import";
  specifier: string;
  range: SourceRange;
}

export interface ParserDiagnostic {
  code: number;
  start: number | null;
  length: number | null;
}

export interface ParseSummary {
  language: ParserLanguage;
  scriptKind: ParserScriptKind;
  declarations: SyntacticDeclaration[];
  moduleReferences: SyntacticModuleReference[];
  diagnostics: ParserDiagnostic[];
  astNodesVisited: number;
  traversalTruncated: boolean;
  declarationsTruncated: boolean;
  moduleReferencesTruncated: boolean;
  diagnosticsTruncated: boolean;
}

export type ParserErrorCode = "invalid_source" | "parser_timeout" | "parser_unavailable" | "parser_queue_full" | "parser_failure";

export class ParserError extends Error {
  constructor(readonly code: ParserErrorCode) {
    super(code);
    this.name = "ParserError";
  }
}

export interface RepositoryParser {
  parse(input: { fileName: string; sourceText: string }): Promise<ParseSummary>;
}
