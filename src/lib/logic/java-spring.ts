import { LOGIC_LIMITS, type LogicFileIdentity, type LogicFileUsage, type LogicRange } from "./contracts";
import { springEvidenceId } from "./identity";
import { normalizeJavaSyntaxResult, normalizeStoredJavaSyntaxEvidence, type JavaSyntaxDeclaration, type JavaSyntaxDiagnostic, type JavaSyntaxReason } from "./java-parser";
import { parseJavaRaw } from "./java-parser-client.cjs";
import { JAVA_LIMITS } from "./java-parser-limits.cjs";
import { LogicSourceIndex } from "./source-ranges";
import { validateLogicFileIdentity, validateLogicFileUsage } from "./validation";

export const JAVA_SPRING_EXTRACTOR_VERSION = "java-wasm-0.27.3-java-0.23.5-spring-1";
const MVC = "org.springframework.web.bind.annotation.";
const STEREOTYPE = "org.springframework.stereotype.";
const STEREOTYPES = new Map<string, Role>([
  [MVC + "RestController", "rest_controller"], [STEREOTYPE + "Controller", "controller"],
  [STEREOTYPE + "Service", "service"], [STEREOTYPE + "Repository", "repository"], [STEREOTYPE + "Component", "component"],
] as const);
const BASES = new Set([
  "org.springframework.data.repository.Repository", "org.springframework.data.repository.CrudRepository",
  "org.springframework.data.repository.ListCrudRepository", "org.springframework.data.repository.PagingAndSortingRepository",
  "org.springframework.data.repository.ListPagingAndSortingRepository", "org.springframework.data.jpa.repository.JpaRepository",
]);
const MAPPINGS = new Map<string, HttpMethod | null>([
  [MVC + "RequestMapping", null], [MVC + "GetMapping", "GET"], [MVC + "PostMapping", "POST"],
  [MVC + "PutMapping", "PUT"], [MVC + "PatchMapping", "PATCH"], [MVC + "DeleteMapping", "DELETE"],
] as const);
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE"] as const;
type HttpMethod = typeof HTTP_METHODS[number];
type Role = "rest_controller" | "controller" | "service" | "repository" | "component" | "spring_data_repository";
type SpringReason = JavaSyntaxReason | "unverified_annotation" | "unsupported_mapping" | "ambiguous_mapping";

export interface SpringNameEvidence {
  text: string;
  range: LogicRange;
  identity: "explicit_import" | "qualified" | "unresolved" | "ambiguous";
  qualifiedName: string | null;
  importRanges: LogicRange[];
}

interface MappingEvidence {
  status: "literal" | "unresolved";
  reason: "unsupported_arguments" | "unresolved_constant" | "dynamic_path" | "unsupported_path_pattern" | "unresolved_http_method" | null;
  path: string | null;
  pathRange: LogicRange | null;
  httpMethod: HttpMethod | null;
  httpMethodRange: LogicRange | null;
  httpMethodType: SpringNameEvidence | null;
}

interface EvidenceBase { id: string; range: LogicRange; ownerId: string }
export type SpringEvidence = EvidenceBase & (
  | { kind: "annotation"; name: SpringNameEvidence; arguments: LogicRange | null; role: Role | null; mapping: MappingEvidence | null;
      reason: "unverified_annotation" | null }
  | { kind: "field"; name: LogicRange; type: SpringNameEvidence }
  | { kind: "parameter"; name: LogicRange; type: SpringNameEvidence }
  | { kind: "base"; name: SpringNameEvidence; role: Role | null }
  | { kind: "assignment"; left: LogicRange; right: LogicRange; operator: LogicRange }
  | { kind: "call"; name: LogicRange; methodName: string; receiver: LogicRange | null; receiverExpression: string | null;
      receiverFieldEvidenceId: string | null; arguments: LogicRange; argumentCount: number;
      resolution: "unresolved"; reason: "cross_file_resolution_deferred" }
  | { kind: "shadow"; name: LogicRange }
);
export interface SpringDeclaration extends JavaSyntaxDeclaration { id: string; ownerId: string | null }
export interface SpringEndpointEvidence {
  controllerId: string;
  methodId: string;
  controllerMappingId: string | null;
  methodMappingId: string;
  httpMethod: HttpMethod | null;
  path: string;
  pathRanges: LogicRange[];
}
export interface SpringEvidencePayload {
  coverage: "complete" | "partial" | "unsupported";
  reasons: SpringReason[];
  declarations: SpringDeclaration[];
  evidence: SpringEvidence[];
  endpoints: SpringEndpointEvidence[];
  diagnostics: JavaSyntaxDiagnostic[];
}
export interface SpringEvidenceResult extends SpringEvidencePayload {
  file: LogicFileIdentity | null;
  usage: LogicFileUsage;
}

const KINDS = ["annotation", "field", "parameter", "base", "assignment", "call", "shadow"] as const;
const IDENTIFIER = "[\\p{ID_Start}$_][\\p{ID_Continue}$_]*";
const SIMPLE = new RegExp(`^${IDENTIFIER}$`, "u");
const THIS_FIELD = new RegExp(`^this\\.(${IDENTIFIER})$`, "u");
const QUALIFIED = new RegExp(`^${IDENTIFIER}(?:\\.${IDENTIFIER})*$`, "u");
const IMPORT = new RegExp(`^import\\s+(${IDENTIFIER}(?:\\.${IDENTIFIER})+)\\s*;$`, "u");
const IMPORT_SIMPLE_SUFFIX = new RegExp(`(${IDENTIFIER})$`, "u");
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const slice = (source: string, range: LogicRange) => source.slice(range.start.offset, range.end.offset);
const contains = (outer: LogicRange, inner: LogicRange) => outer.start.offset <= inner.start.offset && outer.end.offset >= inner.end.offset;
const integer = (value: unknown, cap: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= cap;
const shape = (value: unknown, keys: string[]): value is Record<string, unknown> => value !== null && typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function range(span: unknown, index: LogicSourceIndex): LogicRange {
  if (!Array.isArray(span) || span.length !== 2 || !integer(span[0], LOGIC_LIMITS.sourceBytesPerFile) ||
      !integer(span[1], LOGIC_LIMITS.sourceBytesPerFile) || span[0] >= span[1]) throw new Error("invalid_source_range");
  try { return index.range(span[0], span[1]); } catch { throw new Error("invalid_source_range"); }
}

function validateIdentity(file: LogicFileIdentity, source: string) {
  validateLogicFileIdentity(file, source);
  if (file.language !== "java" || !/\.java$/i.test(file.relativePath) || file.extractorVersion !== JAVA_SPRING_EXTRACTOR_VERSION) {
    throw new Error("unsupported_extractor_input");
  }
}

function failure(file: LogicFileIdentity | null, reason: SpringReason, sourceBytes: number, astNodesVisited: number, elapsedMs: number,
  diagnostics: JavaSyntaxDiagnostic[] = []): SpringEvidenceResult {
  return { file, coverage: "unsupported", reasons: [reason], declarations: [], evidence: [], endpoints: [], diagnostics,
    usage: { sourceBytes, astNodesVisited, functions: 0, elapsedMs } };
}

function nameResolver(source: string, declarations: SpringDeclaration[], shadows: Set<string>) {
  const imports = new Map<string, { qualified: string; range: LogicRange }[]>();
  const unverifiedImports = new Map<string, LogicRange[]>();
  for (const declaration of declarations) {
    if (declaration.kind === "class" || declaration.kind === "interface") shadows.add(slice(source, declaration.nameRange));
    if (declaration.kind !== "import") continue;
    const match = IMPORT.exec(slice(source, declaration.range));
    if (!match) {
      // Static and unusual imports cannot establish identity, but may introduce a
      // conflicting simple name. The parsed name span excludes an on-demand suffix.
      const suffix = source.slice(declaration.nameRange.end.offset, declaration.range.end.offset);
      if (/^\s*\.\s*\*\s*;$/.test(suffix)) continue;
      const simple = IMPORT_SIMPLE_SUFFIX.exec(slice(source, declaration.nameRange))?.[1];
      if (simple) unverifiedImports.set(simple, [...(unverifiedImports.get(simple) ?? []), declaration.range]);
      continue;
    }
    const qualified = match[1];
    const simple = qualified.split(".").at(-1)!;
    imports.set(simple, [...(imports.get(simple) ?? []), { qualified, range: declaration.range }]);
  }
  return (nameRange: LogicRange): SpringNameEvidence => {
    const text = slice(source, nameRange);
    const result: SpringNameEvidence = { text, range: nameRange, identity: "unresolved", qualifiedName: null, importRanges: [] };
    if (!QUALIFIED.test(text) || text.length > LOGIC_LIMITS.labelLength) return result;
    const first = text.split(".")[0];
    const candidates = imports.get(first) ?? [];
    const unverified = unverifiedImports.get(first) ?? [];
    result.importRanges = [...candidates.map(candidate => candidate.range), ...unverified].sort((a, b) => a.start.offset - b.start.offset);
    if (shadows.has(first) || new Set(candidates.map(candidate => candidate.qualified)).size > 1 ||
        (unverified.length && (candidates.length || text.includes("."))) || (text.includes(".") && candidates.length)) {
      result.identity = "ambiguous";
    } else if (text.includes(".")) {
      result.identity = "qualified";
      result.qualifiedName = text;
    } else if (candidates.length) {
      result.identity = "explicit_import";
      result.qualifiedName = candidates[0].qualified;
    }
    return result;
  };
}

// Single literal paths and one explicit RequestMethod enum member. No constant evaluation,
// aliases from other annotations, arrays, placeholder expansion or Java escape decoding.
const PATH_LITERAL = '(?<path>"[^"\\\\\\r\\n]*")';
const NAMED_PATH_ARG = `(?:path|value)\\s*=\\s*${PATH_LITERAL}`;
const PATH_ARG = `(?:(?:path|value)\\s*=\\s*)?${PATH_LITERAL}`;
const METHOD_ARG = `method\\s*=\\s*(?<method>${IDENTIFIER}(?:\\.${IDENTIFIER})+)`;
const MAPPING_ARGS = [PATH_ARG, METHOD_ARG, `${NAMED_PATH_ARG}\\s*,\\s*${METHOD_ARG}`, `${METHOD_ARG}\\s*,\\s*${NAMED_PATH_ARG}`]
  .map(pattern => new RegExp(`^\\(\\s*${pattern}\\s*\\)$`, "du"));
const CONSTANT_PATH = new RegExp(`^\\(\\s*(?:(?:path|value)\\s*=\\s*)?${IDENTIFIER}(?:\\.${IDENTIFIER})*\\s*\\)$`, "u");

function mappingEvidence(qualified: string, args: LogicRange | null, source: string, index: LogicSourceIndex,
  resolveName: ReturnType<typeof nameResolver>, valueShadows: Set<string>): MappingEvidence | null {
  if (!MAPPINGS.has(qualified)) return null;
  const httpMethod = MAPPINGS.get(qualified) ?? null;
  const result: MappingEvidence = { status: "literal", reason: null, path: "", pathRange: null,
    httpMethod, httpMethodRange: null, httpMethodType: null };
  const reject = (reason: NonNullable<MappingEvidence["reason"]>): MappingEvidence => ({ ...result, status: "unresolved", reason, path: null });
  if (!args || /^\(\s*\)$/.test(slice(source, args))) return result;
  const value = slice(source, args);
  const match = MAPPING_ARGS.map(pattern => pattern.exec(value)).find(Boolean);
  if (!match) return reject(CONSTANT_PATH.test(value) ? "unresolved_constant" : "unsupported_arguments");
  const part = (key: string): LogicRange | null => {
    const offsets = match.indices?.groups?.[key];
    return offsets ? index.range(args.start.offset + offsets[0], args.start.offset + offsets[1]) : null;
  };
  const pathRange = part("path");
  if (pathRange) {
    const path = slice(source, pathRange).slice(1, -1);
    result.pathRange = pathRange;
    if (/\$\{|#\{/.test(path)) return reject("dynamic_path");
    if (/[{}*?#]/.test(path) || path.includes("//")) return reject("unsupported_path_pattern");
    if (path.length > LOGIC_LIMITS.labelLength || /[\x00-\x1f\x7f]/.test(path) || (path !== "" && !path.startsWith("/"))) return reject("unsupported_arguments");
    result.path = path;
  }
  const methodRange = part("method");
  if (methodRange) {
    result.httpMethodRange = methodRange;
    const methodText = slice(source, methodRange);
    const dot = methodText.lastIndexOf(".");
    const type = resolveName(index.range(methodRange.start.offset, methodRange.start.offset + dot));
    // Enum-member syntax occurs in an expression context. A field using the first
    // name can shadow the apparent type/package; defer that mapping conservatively.
    if (valueShadows.has(type.text.split(".")[0])) {
      type.identity = "ambiguous";
      type.qualifiedName = null;
    }
    result.httpMethodType = type;
    const verb = HTTP_METHODS.find(method => method === methodText.slice(dot + 1));
    if (httpMethod !== null || type.qualifiedName !== MVC + "RequestMethod" || !verb) return reject("unresolved_http_method");
    result.httpMethod = verb;
  }
  return result;
}

function endpointEvidence(declarations: SpringDeclaration[], evidence: SpringEvidence[], reasons: Set<SpringReason>): SpringEndpointEvidence[] {
  const endpoints: SpringEndpointEvidence[] = [];
  const annotations = evidence.filter((item): item is Extract<SpringEvidence, {kind: "annotation"}> => item.kind === "annotation");
  for (const controller of declarations.filter(item => item.kind === "class")) {
    const classAnnotations = annotations.filter(item => item.ownerId === controller.id);
    if (!classAnnotations.some(item => item.role === "controller" || item.role === "rest_controller")) continue;
    const classMappings = classAnnotations.filter(item => item.mapping !== null);
    const classMapping = classMappings[0];
    if (classMappings.length > 1) { reasons.add("ambiguous_mapping"); continue; }
    // Type-level verb restrictions and custom composed mappings require framework semantics.
    if (classMapping && (classMapping.mapping!.status !== "literal" || classMapping.mapping!.httpMethod !== null)) {
      reasons.add("unsupported_mapping"); continue;
    }
    if (classAnnotations.some(item => item.role === null && item.mapping === null)) continue;
    for (const method of declarations.filter(item => item.kind === "method" && item.ownerId === controller.id)) {
      const methodAnnotations = annotations.filter(item => item.ownerId === method.id);
      const mappings = methodAnnotations.filter(item => item.mapping !== null);
      if (mappings.length > 1) { reasons.add("ambiguous_mapping"); continue; }
      const methodMapping = mappings[0];
      if (!methodMapping || methodMapping.mapping!.status !== "literal" || !method.body ||
          methodAnnotations.some(item => item.role === null && item.mapping === null)) continue;
      const prefix = classMapping?.mapping?.path ?? "";
      const suffix = methodMapping.mapping!.path!;
      const path = prefix.endsWith("/") && suffix.startsWith("/") ? prefix.slice(0, -1) + suffix : prefix + suffix;
      if (path.length > LOGIC_LIMITS.labelLength) { reasons.add("unsupported_mapping"); continue; }
      endpoints.push({ controllerId: controller.id, methodId: method.id, controllerMappingId: classMapping?.id ?? null,
        methodMappingId: methodMapping.id, httpMethod: methodMapping.mapping!.httpMethod, path,
        pathRanges: [classMapping?.mapping?.pathRange, methodMapping.mapping!.pathRange].filter((item): item is LogicRange => Boolean(item)) });
    }
  }
  return endpoints;
}

type SpringDraft = { declarations: unknown[]; evidence: unknown[]; coverageReasons: SpringReason[]; reason: null; diagnostics: unknown };
function springDraft(raw: Record<string, unknown>): raw is Record<string, unknown> & SpringDraft {
  return raw.reason === null && Array.isArray(raw.declarations) && Array.isArray(raw.evidence) &&
    raw.declarations.length + raw.evidence.length <= JAVA_LIMITS.records && Array.isArray(raw.coverageReasons) &&
    raw.coverageReasons.length <= 1 && raw.coverageReasons.every(reason => reason === "unsupported_syntax");
}
function rejectedEvidence(reason: SpringReason, diagnostics: JavaSyntaxDiagnostic[] = []): SpringEvidencePayload {
  return { coverage: "unsupported", reasons: [reason], declarations: [], evidence: [], endpoints: [], diagnostics };
}

/** Re-derive the same semantic evidence for both ingress and persisted envelopes. */
function normalizeSpringDraft(raw: SpringDraft, file: LogicFileIdentity, source: string,
  syntaxDeclarations: JavaSyntaxDeclaration[]): SpringEvidencePayload {
  const reject = rejectedEvidence;
  try {
    const declarations: SpringDeclaration[] = [];
    const owners = new Map<number, SpringDeclaration>();
    let currentType: SpringDeclaration | null = null;
    for (const declaration of syntaxDeclarations) {
      if (!["class", "interface", "method", "constructor", "import", "package"].includes(declaration.kind)) return reject("parser_failure");
      const callable = declaration.definition !== null;
      if (callable && (!currentType?.body || !contains(currentType.body, declaration.range))) return reject("invalid_source_range");
      const row: SpringDeclaration = { ...declaration, id: declaration.definition?.id ?? springEvidenceId(file, declaration.kind, declaration.range), ownerId: callable ? currentType!.id : null };
      if (declaration.kind === "class" || declaration.kind === "interface") currentType = row;
      if (owners.has(row.range.start.offset)) return reject("invalid_source_range");
      owners.set(row.range.start.offset, row);
      declarations.push(row);
    }
    const index = new LogicSourceIndex(source);
    const reasons = new Set<SpringReason>(raw.coverageReasons);
    const drafts = raw.evidence.map(item => {
      if (!shape(item, ["kind", "span", "owner", "parts", "count"]) || !KINDS.includes(item.kind as typeof KINDS[number]) ||
          !integer(item.owner, source.length) || !Array.isArray(item.parts)) throw new Error("parser_failure");
      const kind = item.kind as typeof KINDS[number];
      const expected = kind === "call" || kind === "assignment" ? 3 : kind === "base" || kind === "shadow" ? 1 : 2;
      if (item.parts.length !== expected) throw new Error("parser_failure");
      const owner = owners.get(item.owner);
      const evidenceRange = range(item.span, index);
      const isType = owner?.kind === "class" || owner?.kind === "interface";
      const isCallable = owner?.kind === "method" || owner?.kind === "constructor";
      if (!owner || !contains(owner.range, evidenceRange) || !(isType || isCallable)) throw new Error("invalid_source_range");
      const parts = item.parts.map((part, i) => {
        if (part === null && i === 1 && (kind === "annotation" || kind === "call")) return null;
        const normalized = range(part, index);
        if (!contains(evidenceRange, normalized)) throw new Error("invalid_source_range");
        return normalized;
      });
      const area = kind === "field" || kind === "assignment" || kind === "call" ? owner.body : kind === "parameter" ? owner.parameters : owner.range;
      if (!area || !contains(area, evidenceRange) || (kind === "field" && !isType) || (kind === "base" && owner.kind !== "interface") ||
          ((kind === "parameter" || kind === "assignment") && owner.kind !== "constructor") ||
          (kind === "call" && (!isCallable || !integer(item.count, LOGIC_LIMITS.astNodesPerFile))) ||
          (kind !== "call" && item.count !== null)) throw new Error("invalid_source_range");
      const [first, second, third] = parts;
      if ((kind === "annotation" && (evidenceRange.end.offset > owner.nameRange.start.offset ||
          (second && (first!.end.offset > second.start.offset || !slice(source, second).endsWith(")"))))) ||
          (kind === "base" && (!owner.body || evidenceRange.end.offset > owner.body.start.offset)) ||
          ((kind === "field" || kind === "parameter") && (!SIMPLE.test(slice(source, first!)) || second!.end.offset > first!.start.offset)) ||
          (kind === "assignment" && (first!.end.offset > third!.start.offset || third!.end.offset > second!.start.offset)) ||
          (kind === "call" && (!SIMPLE.test(slice(source, first!)) || first!.end.offset > third!.start.offset ||
            (second && second.end.offset > first!.start.offset)))) throw new Error("invalid_source_range");
      return { kind, range: evidenceRange, owner, parts, count: item.count as number | null };
    });
    const shadows = new Set(drafts.filter(item => item.kind === "shadow").map(item => slice(source, item.parts[0]!)));
    const valueShadows = new Set(drafts.filter(item => item.kind === "field").map(item => slice(source, item.parts[0]!)));
    const resolveName = nameResolver(source, declarations, shadows);
    const calls = new Map<string, number>();
    const seen = new Set<string>();
    let retained = bytes(declarations) + 512;
    const evidence: SpringEvidence[] = [];
    for (const draft of drafts) {
      const [first, second, third] = draft.parts;
      const base = { id: springEvidenceId(file, draft.kind, draft.range, first), range: draft.range, ownerId: draft.owner.id };
      if (seen.has(base.id)) return reject("parser_failure");
      seen.add(base.id);
      let item: SpringEvidence;
      switch (draft.kind) {
        case "annotation": {
          if (source[draft.range.start.offset] !== "@" || (second && !slice(source, second).startsWith("("))) return reject("invalid_source_range");
          const name = resolveName(first!);
          const typeOwner = draft.owner.kind === "class" || draft.owner.kind === "interface";
          const role = typeOwner ? STEREOTYPES.get(name.qualifiedName ?? "") ?? null : null;
          const mapping = draft.owner.kind !== "constructor" ? mappingEvidence(name.qualifiedName ?? "", second, source, index, resolveName, valueShadows) : null;
          const reason = !role && !mapping ? "unverified_annotation" : null;
          if (reason) reasons.add(reason);
          if (mapping?.status === "unresolved") reasons.add("unsupported_mapping");
          item = { ...base, kind: "annotation", name, arguments: second, role, mapping, reason }; break;
        }
        case "base": {
          const name = resolveName(first!);
          item = { ...base, kind: "base", name, role: name.qualifiedName && BASES.has(name.qualifiedName) ? "spring_data_repository" : null }; break;
        }
        case "field":
          item = { ...base, kind: "field", name: first!, type: resolveName(second!) }; break;
        case "parameter":
          item = { ...base, kind: "parameter", name: first!, type: resolveName(second!) }; break;
        case "assignment":
          item = { ...base, kind: draft.kind, left: first!, right: second!, operator: third! }; break;
        case "shadow": item = { ...base, kind: draft.kind, name: first! }; break;
        case "call": {
          const count = (calls.get(base.ownerId) ?? 0) + 1;
          if (count > LOGIC_LIMITS.callSitesPerFunction) return reject("resource_limit");
          calls.set(base.ownerId, count);
          if (!slice(source, third!).startsWith("(") || !slice(source, third!).endsWith(")")) return reject("invalid_source_range");
          item = { ...base, kind: "call", name: first!, methodName: slice(source, first!), receiver: second,
            receiverExpression: second ? slice(source, second) : null, receiverFieldEvidenceId: null, arguments: third!, argumentCount: draft.count!,
            resolution: "unresolved", reason: "cross_file_resolution_deferred" }; break;
        }
      }
      retained += bytes(item) + 1;
      if (retained > JAVA_LIMITS.resultBytes) return reject("resource_limit");
      evidence.push(item);
    }
    // Link only an explicit this.field spelling to a unique field declaration in the
    // enclosing source type. A bare name may be shadowed by a local or parameter.
    const byId = new Map(declarations.map(item => [item.id, item]));
    const fields = evidence.filter(item => item.kind === "field");
    for (const call of evidence) {
      if (call.kind !== "call" || !call.receiverExpression) continue;
      const fieldName = THIS_FIELD.exec(call.receiverExpression)?.[1];
      if (!fieldName) continue;
      const ownerId = byId.get(call.ownerId)?.ownerId;
      const matches = fields.filter(field => field.ownerId === ownerId && slice(source, field.name) === fieldName);
      if (matches.length === 1) call.receiverFieldEvidenceId = matches[0].id;
    }
    const endpoints = endpointEvidence(declarations, evidence, reasons);
    return { coverage: reasons.size ? "partial" : "complete", reasons: [...reasons], declarations, evidence, endpoints, diagnostics: [] };
  } catch (error) {
    return reject(error instanceof Error && error.message === "invalid_source_range" ? "invalid_source_range" : "parser_failure");
  }
}

/** Validate compact tree-derived drafts against the original source and immutable request scope. */
export function normalizeSpringEvidence(raw: unknown, file: LogicFileIdentity, source: string, elapsedMs: number): SpringEvidenceResult {
  validateIdentity(file, source);
  file = { ...file };
  const sourceBytes = Buffer.byteLength(source, "utf8");
  const reject = (reason: SpringReason, visited = 0) => failure(file, reason, sourceBytes, visited, elapsedMs);
  if (shape(raw, ["reason", "declarations", "diagnostics", "astNodesVisited"]) && raw.reason !== null) {
    const syntax = normalizeJavaSyntaxResult(raw, file, source, elapsedMs);
    return failure(file, syntax.reason ?? "parser_failure", sourceBytes, syntax.usage.astNodesVisited, elapsedMs, syntax.diagnostics);
  }
  if (!shape(raw, ["reason", "declarations", "diagnostics", "astNodesVisited", "coverageReasons", "evidence"]) || !springDraft(raw) ||
      !integer(raw.astNodesVisited, LOGIC_LIMITS.astNodesPerFile)) return reject("parser_failure");
  const visited = raw.astNodesVisited;
  try {
    if (bytes(raw) > JAVA_LIMITS.resultBytes) return reject("resource_limit", visited);
    const syntax = normalizeJavaSyntaxResult({ reason: null, declarations: raw.declarations, diagnostics: raw.diagnostics, astNodesVisited: visited }, file, source, elapsedMs);
    if (syntax.reason) return reject(syntax.reason, visited);
    const payload = normalizeSpringDraft(raw, file, source, syntax.declarations);
    if (payload.coverage === "unsupported") return reject(payload.reasons[0], visited);
    const result = { file, ...payload, usage: syntax.usage };
    return bytes(result) <= JAVA_LIMITS.resultBytes ? result : reject("resource_limit", visited);
  } catch (error) {
    return reject(error instanceof Error && error.message === "invalid_source_range" ? "invalid_source_range" : "parser_failure", visited);
  }
}

/** Revalidate retained source evidence independently of the original per-mode response usage. */
export function normalizeStoredSpringEvidence(raw: unknown, file: LogicFileIdentity, source: string): SpringEvidencePayload {
  validateIdentity(file, source);
  if (shape(raw, ["reason", "declarations", "diagnostics"]) && raw.reason !== null) {
    const syntax = normalizeStoredJavaSyntaxEvidence(raw, file, source);
    return rejectedEvidence(syntax.reason ?? "parser_failure", syntax.diagnostics);
  }
  if (!shape(raw, ["reason", "declarations", "diagnostics", "coverageReasons", "evidence"]) || !springDraft(raw)) return rejectedEvidence("parser_failure");
  if (bytes(raw) > JAVA_LIMITS.resultBytes) return rejectedEvidence("resource_limit");
  const syntax = normalizeStoredJavaSyntaxEvidence({ reason: null, declarations: raw.declarations, diagnostics: raw.diagnostics }, file, source);
  if (syntax.reason) return rejectedEvidence(syntax.reason);
  const payload = normalizeSpringDraft(raw, file, source, syntax.declarations);
  const { declarations, evidence, endpoints, diagnostics } = payload;
  return bytes({ declarations, evidence, endpoints, diagnostics }) <= JAVA_LIMITS.resultBytes ? payload : rejectedEvidence("resource_limit");
}

export async function extractSpringEvidence(file: LogicFileIdentity, source: string,
  options: { signal?: AbortSignal; timeoutMs?: number; maxAstNodes?: number } = {}): Promise<SpringEvidenceResult> {
  const started = performance.now();
  const elapsed = () => Math.ceil(performance.now() - started);
  const timeout = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.min(LOGIC_LIMITS.elapsedMsPerFile, options.timeoutMs)) : LOGIC_LIMITS.elapsedMsPerFile;
  const sourceBytes = typeof source === "string" && source.length <= LOGIC_LIMITS.sourceBytesPerFile ? Buffer.byteLength(source, "utf8") : 0;
  if (typeof source !== "string" || source.length > LOGIC_LIMITS.sourceBytesPerFile || sourceBytes > LOGIC_LIMITS.sourceBytesPerFile) return failure(null, "resource_limit", 0, 0, elapsed());
  if (!source.isWellFormed() || source.includes("\0")) return failure(null, "syntax_error", 0, 0, elapsed());
  validateIdentity(file, source);
  const scoped = { ...file };
  const remaining = timeout - (performance.now() - started);
  if (remaining <= 0) return failure(scoped, "parser_timeout", sourceBytes, 0, elapsed());
  let raw: unknown;
  try { raw = await parseJavaRaw(source, { mode: "spring", signal: options.signal, timeoutMs: remaining, maxAstNodes: options.maxAstNodes }); }
  catch { return failure(scoped, "parser_unavailable", sourceBytes, 0, elapsed()); }
  const result = normalizeSpringEvidence(raw, scoped, source, elapsed());
  result.usage.elapsedMs = elapsed();
  const stopped = options.signal?.aborted ? "parser_cancelled" : performance.now() - started >= timeout ? "parser_timeout" : null;
  if (stopped) return failure(scoped, stopped, sourceBytes, result.usage.astNodesVisited, elapsed());
  validateLogicFileUsage(result.usage);
  return result;
}
