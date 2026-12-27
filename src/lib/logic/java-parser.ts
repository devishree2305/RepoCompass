import { LOGIC_LIMITS, type LogicFileIdentity, type LogicFileUsage, type LogicFunctionDefinition, type LogicRange } from "./contracts";
import { functionId } from "./identity";
import { LogicSourceIndex } from "./source-ranges";
import { validateLogicFileIdentity, validateLogicFileUsage } from "./validation";
import { parseJavaRaw } from "./java-parser-client.cjs";
import { JAVA_LIMITS } from "./java-parser-limits.cjs";

export const JAVA_SYNTAX_EXTRACTOR_VERSION = "java-wasm-0.27.3-java-0.23.5-syntax-1";

const KINDS = ["package", "import", "class", "interface", "method", "constructor", "parameter", "annotation"] as const;
const REASONS = ["syntax_error", "unsupported_syntax", "invalid_source_range", "resource_limit", "parser_failure",
  "parser_unavailable", "parser_timeout", "parser_cancelled", "parser_busy"] as const;
const DIAGNOSTIC_CODES = ["syntax_error", "missing_node", "unsupported_syntax"] as const;

export type JavaSyntaxReason = (typeof REASONS)[number];
export interface JavaSyntaxDeclaration {
  kind: (typeof KINDS)[number];
  range: LogicRange;
  nameRange: LogicRange;
  body: LogicRange | null;
  parameters: LogicRange | null;
  /** Exact declaration prefix before a body, or the whole bodyless method declaration. */
  signature: LogicRange | null;
  /** Function declaration identity is present for methods and constructors only. */
  definition: LogicFunctionDefinition | null;
}
export interface JavaSyntaxDiagnostic { code: (typeof DIAGNOSTIC_CODES)[number]; range: LogicRange }
export interface JavaSyntaxEvidence {
  coverage: "complete" | "unsupported";
  reason: JavaSyntaxReason | null;
  declarations: JavaSyntaxDeclaration[];
  diagnostics: JavaSyntaxDiagnostic[];
}
export interface JavaSyntaxResult extends JavaSyntaxEvidence {
  usage: LogicFileUsage;
}

function object(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function member<T extends string>(value: unknown, members: readonly T[]): value is T {
  return typeof value === "string" && members.some(item => item === value);
}

function boundedInteger(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function range(value: unknown, index: LogicSourceIndex, allowEmpty = false): LogicRange {
  if (!Array.isArray(value) || value.length !== 2 || !boundedInteger(value[0], LOGIC_LIMITS.sourceBytesPerFile) ||
      !boundedInteger(value[1], LOGIC_LIMITS.sourceBytesPerFile) || (!allowEmpty && value[0] === value[1])) {
    throw new Error("invalid_source_range");
  }
  try { return index.range(value[0], value[1]); } catch { throw new Error("invalid_source_range"); }
}

function contains(outer: LogicRange, inner: LogicRange | null): boolean {
  return inner === null || (inner.start.offset >= outer.start.offset && inner.end.offset <= outer.end.offset);
}

type SyntaxDraft = { reason: JavaSyntaxReason | null; declarations: unknown[]; diagnostics: unknown[] };
const syntaxFailure = (reason: JavaSyntaxReason): JavaSyntaxEvidence => ({ coverage: "unsupported", reason, declarations: [], diagnostics: [] });

function syntaxDraft(raw: Record<string, unknown>): raw is Record<string, unknown> & SyntaxDraft {
  return (raw.reason === null || member(raw.reason, REASONS)) && Array.isArray(raw.declarations) &&
    raw.declarations.length <= JAVA_LIMITS.records && Array.isArray(raw.diagnostics) && raw.diagnostics.length <= JAVA_LIMITS.diagnostics;
}

/** Shared source and declaration checks for worker responses and retained evidence. */
function normalizeSyntaxDraft(raw: SyntaxDraft, file: LogicFileIdentity, source: string): JavaSyntaxEvidence {
  if ((raw.reason !== null && raw.declarations.length) || (raw.reason === null && raw.diagnostics.length)) return syntaxFailure("parser_failure");
  const index = new LogicSourceIndex(source);
  const declarations: JavaSyntaxDeclaration[] = [];
  const diagnostics: JavaSyntaxDiagnostic[] = [];
  let functions = 0;
  let lastOffset = -1;
  let retainedBytes = 512;
  const functionKeys = new Set<string>();
  try {
    if (Buffer.byteLength(JSON.stringify(raw), "utf8") > JAVA_LIMITS.resultBytes) return syntaxFailure("resource_limit");
    for (const item of raw.declarations) {
      if (!object(item, ["kind", "span", "name", "body", "parameters"]) || !member(item.kind, KINDS)) return syntaxFailure("parser_failure");
      const declaration = range(item.span, index);
      const nameRange = range(item.name, index);
      const body = item.body === null ? null : range(item.body, index);
      const parameters = item.parameters === null ? null : range(item.parameters, index);
      const callable = item.kind === "method" || item.kind === "constructor";
      const type = item.kind === "class" || item.kind === "interface";
      if (declaration.start.offset < lastOffset || !contains(declaration, nameRange) || !contains(declaration, body) ||
          !contains(declaration, parameters) || (callable !== (parameters !== null)) ||
          ((type || item.kind === "constructor") && body === null) || (!type && !callable && body !== null) ||
          (body && (nameRange.end.offset > body.start.offset || source[body.start.offset] !== "{" || source[body.end.offset - 1] !== "}")) ||
          (parameters && (nameRange.end.offset > parameters.start.offset || (body && parameters.end.offset > body.start.offset) ||
            source[parameters.start.offset] !== "(" || source[parameters.end.offset - 1] !== ")"))) {
        return syntaxFailure("invalid_source_range");
      }
      lastOffset = declaration.start.offset;
      let definition: LogicFunctionDefinition | null = null;
      if (callable) {
        if (++functions > LOGIC_LIMITS.functionsPerFile) return syntaxFailure("resource_limit");
        const name = source.slice(nameRange.start.offset, nameRange.end.offset);
        if (!name || name.length > LOGIC_LIMITS.labelLength || name.includes("\0")) return syntaxFailure("resource_limit");
        definition = { id: functionId(file, { declaration, body }), name, declaration, body };
        if (functionKeys.has(definition.id)) return syntaxFailure("parser_failure");
        functionKeys.add(definition.id);
      }
      const signature = callable ? (body ? index.range(declaration.start.offset, body.start.offset) : declaration) : null;
      const record = { kind: item.kind, range: declaration, nameRange, body, parameters, signature, definition };
      retainedBytes += Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
      if (retainedBytes > JAVA_LIMITS.resultBytes) return syntaxFailure("resource_limit");
      declarations.push(record);
    }
    for (const item of raw.diagnostics) {
      if (!object(item, ["code", "span"]) || !member(item.code, DIAGNOSTIC_CODES)) return syntaxFailure("parser_failure");
      const diagnostic = { code: item.code, range: range(item.span, index, true) };
      retainedBytes += Buffer.byteLength(JSON.stringify(diagnostic), "utf8") + 1;
      if (retainedBytes > JAVA_LIMITS.resultBytes) return syntaxFailure("resource_limit");
      diagnostics.push(diagnostic);
    }
    return { coverage: raw.reason === null ? "complete" : "unsupported", reason: raw.reason, declarations, diagnostics };
  } catch (error) {
    return syntaxFailure(error instanceof Error && error.message === "invalid_source_range" ? "invalid_source_range" : "parser_failure");
  }
}

/** Validate the worker response against the exact original stored text and scoped identity. */
export function normalizeJavaSyntaxResult(raw: unknown, file: LogicFileIdentity, source: string, elapsedMs: number): JavaSyntaxResult {
  validateLogicFileIdentity(file, source);
  const sourceBytes = Buffer.byteLength(source, "utf8");
  if (!object(raw, ["reason", "declarations", "diagnostics", "astNodesVisited"]) || !syntaxDraft(raw) ||
      !boundedInteger(raw.astNodesVisited, LOGIC_LIMITS.astNodesPerFile)) {
    return { ...syntaxFailure("parser_failure"), usage: { sourceBytes, astNodesVisited: 0, functions: 0, elapsedMs } };
  }
  const evidence = normalizeSyntaxDraft(raw, file, source);
  const usage = { sourceBytes, astNodesVisited: raw.astNodesVisited, functions: evidence.declarations.filter(item => item.definition !== null).length, elapsedMs };
  const result = { ...evidence, usage };
  return Buffer.byteLength(JSON.stringify(result), "utf8") <= JAVA_LIMITS.resultBytes ? result :
    { ...syntaxFailure("resource_limit"), usage: { ...usage, functions: 0 } };
}

/** Re-derive stored syntax evidence without manufacturing a parser response or usage. */
export function normalizeStoredJavaSyntaxEvidence(raw: unknown, file: LogicFileIdentity, source: string): JavaSyntaxEvidence {
  validateLogicFileIdentity(file, source);
  if (!object(raw, ["reason", "declarations", "diagnostics"]) || !syntaxDraft(raw)) return syntaxFailure("parser_failure");
  const evidence = normalizeSyntaxDraft(raw, file, source);
  return Buffer.byteLength(JSON.stringify(evidence), "utf8") <= JAVA_LIMITS.resultBytes ? evidence : syntaxFailure("resource_limit");
}

/** Syntax evidence only; the caller supplies the immutable snapshot text and scope. */
export async function parseJavaSyntax(file: LogicFileIdentity, source: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<JavaSyntaxResult> {
  const started = performance.now();
  const timeout = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.min(LOGIC_LIMITS.elapsedMsPerFile, options.timeoutMs)) : LOGIC_LIMITS.elapsedMsPerFile;
  const rejected = (reason: JavaSyntaxReason): JavaSyntaxResult => ({ coverage: "unsupported", reason,
    declarations: [], diagnostics: [], usage: { sourceBytes: 0, astNodesVisited: 0, functions: 0,
      elapsedMs: Math.ceil(performance.now() - started) } });
  if (typeof source !== "string" || source.length > LOGIC_LIMITS.sourceBytesPerFile ||
      Buffer.byteLength(source, "utf8") > LOGIC_LIMITS.sourceBytesPerFile) return rejected("resource_limit");
  if (!source.isWellFormed() || source.includes("\0")) return rejected("syntax_error");
  validateLogicFileIdentity(file, source);
  if (file.language !== "java" || !/\.java$/i.test(file.relativePath) || file.extractorVersion !== JAVA_SYNTAX_EXTRACTOR_VERSION) {
    throw new Error("unsupported_extractor_input");
  }
  const scopedFile = { ...file };
  let raw: unknown;
  const remaining = timeout - (performance.now() - started);
  if (remaining <= 0) return rejected("parser_timeout");
  try { raw = await parseJavaRaw(source, { signal: options.signal, timeoutMs: remaining }); }
  catch { return rejected("parser_unavailable"); }
  const result = normalizeJavaSyntaxResult(raw, scopedFile, source, Math.ceil(performance.now() - started));
  result.usage.elapsedMs = Math.ceil(performance.now() - started);
  const stopped = options.signal?.aborted ? "parser_cancelled" : performance.now() - started >= timeout ? "parser_timeout" : null;
  if (stopped && (result.declarations.length || result.diagnostics.length || result.reason === null)) {
    return { ...result, coverage: "unsupported", reason: stopped, declarations: [], diagnostics: [],
      usage: { ...result.usage, functions: 0 } };
  }
  if (result.coverage === "complete") validateLogicFileUsage(result.usage);
  return result;
}
