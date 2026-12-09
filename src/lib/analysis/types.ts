export type ParserLanguage = "javascript" | "typescript";
export type ParserScriptKind = "js" | "jsx" | "ts" | "tsx";
export type SymbolKind = "function" | "class" | "method" | "constructor" | "interface" | "type" | "enum" | "variable";

export interface SourcePosition {
  /** Zero-based UTF-16 code-unit offset. */
  offset: number;
  /** One-based line and column, with columns counted in UTF-16 code units. */
  line: number;
  column: number;
}

export interface SourceRange {
  start: SourcePosition;
  /** Exclusive end position. */
  end: SourcePosition;
}

export interface SyntacticSymbol {
  name: string;
  kind: SymbolKind;
  enclosing?: { name: string; kind: SymbolKind };
  /** Export evidence is syntactic and is not a complete semantic export analysis. */
  export: {
    declarationModifier: boolean;
    default: boolean;
    exportedNames: string[];
  };
  range: SourceRange;
}

export type ModuleReferenceKind =
  | "import"
  | "re-export"
  | "local-export"
  | "local-alias"
  | "export-all"
  | "dynamic-import"
  | "computed-import"
  | "require"
  | "nonliteral-require"
  | "import-equals"
  | "import-type";

export interface ModuleBinding {
  kind: "default" | "named" | "namespace" | "side-effect" | "all";
  typeOnly?: boolean;
  imported?: string;
  local?: string;
  exported?: string;
}

export interface SyntacticModuleReference {
  kind: ModuleReferenceKind;
  /** Null for local exports/aliases and references whose module expression is not literal. */
  specifier: string | null;
  specifierTruncated: boolean;
  typeOnly: boolean;
  bindings: ModuleBinding[];
  /** Range covers the complete import/export declaration or call expression. */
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
  symbols: SyntacticSymbol[];
  moduleReferences: SyntacticModuleReference[];
  diagnostics: ParserDiagnostic[];
  astNodesVisited: number;
  traversalTruncated: boolean;
  symbolsTruncated: boolean;
  moduleReferencesTruncated: boolean;
  bindingsTruncated: boolean;
  boundedValuesTruncated: boolean;
  diagnosticsTruncated: boolean;
  resultTruncated: boolean;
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
