import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isSafeRelativePosixPath } from "../indexing/file-selection";
import { LOGIC_LIMITS, LOGIC_REASONS, LOGIC_SCHEMA_VERSION, type LogicFileIdentity, type LogicFileUsage,
  type LogicFunctionResult, type LogicLanguage, type LogicRange } from "./contracts";
import { JAVA_LOGIC_EXTRACTOR_VERSION } from "./java-extractor";
import { type JavaSyntaxDiagnostic } from "./java-parser";
import { JAVA_SPRING_EXTRACTOR_VERSION, normalizeSpringEvidence, normalizeStoredSpringEvidence, type SpringEvidencePayload, type SpringEvidenceResult } from "./java-spring";
import { LogicSourceIndex } from "./source-ranges";
import { TYPESCRIPT_LOGIC_EXTRACTOR_VERSION } from "./typescript-extractor";
import { validateLogicFileIdentity, validateLogicFileUsage, validateLogicResult, validateLogicRunUsage } from "./validation";

export const LOGIC_PIPELINE_VERSION = "repo-logic-m13.2-1";
export type LogicProfile = "typescript" | "java" | "spring";
/** Only explicit, known profiles enable the optional logic feature. */
export function configuredLogicProfile(value: string | undefined): LogicProfile | undefined {
  return value === "typescript" || value === "java" || value === "spring" ? value : undefined;
}
export type Coverage = "complete" | "partial" | "unsupported";
export const LOGIC_PERSISTENCE_LIMITS = Object.freeze({ batchFiles: 8, attempts: 3, reasons: 32, diagnostics: 50 });
export interface LogicVersions {
  schemaVersion: string; pipelineVersion: string; typescriptExtractorVersion: string;
  javaCfgExtractorVersion: string | null; springExtractorVersion: string | null;
}
export interface LogicFileScope extends LogicVersions { id: string; repositoryId: string; snapshotId: string }
export interface ManifestFile {
  fileId: string; ordinal: number; relativePath: string; language: LogicLanguage;
  contentSha256: string | null; storedBytes: number | null;
}
export type FileSource = ManifestFile & { source: string | null };
type FileInputIdentity = {
  fileId: string; ordinal: number; contentSha256: string | null;
};
type SkippedFileInput = FileInputIdentity & { kind: "skipped"; reason: "source_unavailable" | "resource_limit" | "invalid_source" };
export type LogicFileInput = SkippedFileInput | (FileInputIdentity & { kind: "extracted"; cfg: unknown; spring: unknown });
export type StoredLogicFileInput = SkippedFileInput | (FileInputIdentity & {
  kind: "stored"; cfg: unknown; spring: unknown; usage: LogicFileUsage;
});
export interface ValidatedFile {
  manifest: ManifestFile; coverage: Coverage; reasons: string[]; functions: LogicFunctionResult[];
  diagnostics: JavaSyntaxDiagnostic[]; springCoverage: Coverage | null; springReasons: string[];
  springEvidence: Pick<SpringEvidenceResult, "declarations" | "evidence" | "endpoints" | "diagnostics"> | null;
  usage: LogicFileUsage; functionBytes: number; resultBytes: number;
}

const JAVA_REASONS = ["syntax_error", "unsupported_syntax", "invalid_source_range", "resource_limit", "parser_failure",
  "parser_unavailable", "parser_timeout", "parser_cancelled", "parser_busy"] as const;
const CFG_REASONS = [...new Set([...LOGIC_REASONS, ...JAVA_REASONS])];
const SPRING_REASONS = [...JAVA_REASONS, "unverified_annotation", "unsupported_mapping", "ambiguous_mapping"];
const COVERAGE = ["complete", "partial", "unsupported"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
export const isHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

export class InvalidLogicInput extends Error { constructor() { super("invalid_logic_input"); } }
export class LogicBudgetExceeded extends Error { constructor() { super("logic_resource_limit"); } }
export function requireInput(condition: unknown): asserts condition { if (!condition) throw new InvalidLogicInput(); }
export function requireBudget(condition: unknown): asserts condition { if (!condition) throw new LogicBudgetExceeded(); }
export function integer(value: unknown, cap: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= cap;
}

/** Detach bounded JSON before any asynchronous operation. Accessors, cycles, sparse arrays,
 * exotic objects and unencodable JSONB text are rejected without invoking toJSON. */
export function copyJson(value: unknown, limit = LOGIC_LIMITS.resultBytesPerRun): unknown {
  let remaining = limit;
  const charge = (bytes: number) => { remaining -= bytes; requireBudget(remaining >= 0); };
  function visit(item: unknown, depth: number): unknown {
    requireBudget(depth <= 32);
    if (item === null || typeof item === "boolean") { charge(item === null ? 4 : item ? 4 : 5); return item; }
    if (typeof item === "number") { requireInput(Number.isFinite(item) && Number.isSafeInteger(item)); charge(jsonBytes(item)); return item; }
    if (typeof item === "string") {
      requireInput(item.isWellFormed() && !item.includes("\0")); requireBudget(item.length <= remaining);
      charge(jsonBytes(item)); return item;
    }
    requireInput(item !== null && typeof item === "object");
    charge(2);
    if (Array.isArray(item)) {
      requireInput(Object.getPrototypeOf(item) === Array.prototype && item.length <= 512 && Reflect.ownKeys(item).length === item.length + 1);
      return Array.from({ length: item.length }, (_, i) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
        requireInput(descriptor?.enumerable && "value" in descriptor); charge(i ? 1 : 0);
        return visit(descriptor.value, depth + 1);
      });
    }
    requireInput(Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null);
    const keys = Reflect.ownKeys(item); requireInput(keys.length <= 64);
    const entries = keys.map((key, i) => {
      requireInput(typeof key === "string" && key.length <= 128 && key.isWellFormed() && !key.includes("\0"));
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      requireInput(descriptor?.enumerable && "value" in descriptor);
      charge(jsonBytes(key) + 1 + (i ? 1 : 0)); return [key, visit(descriptor.value, depth + 1)];
    });
    return Object.fromEntries(entries);
  }
  return visit(value, 0);
}

function object(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  requireInput(value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function reasons(value: unknown, allowed: readonly string[]): string[] {
  requireInput(Array.isArray(value) && value.length <= LOGIC_PERSISTENCE_LIMITS.reasons &&
    value.every(reason => typeof reason === "string" && allowed.includes(reason)) && new Set(value).size === value.length);
  return value;
}
function coverage(value: unknown, codes: string[]): asserts value is Coverage {
  requireInput(COVERAGE.some(kind => kind === value) && (value === "complete") === (codes.length === 0));
}

export function logicVersions(profile: LogicProfile): LogicVersions {
  return { schemaVersion: LOGIC_SCHEMA_VERSION, pipelineVersion: LOGIC_PIPELINE_VERSION,
    typescriptExtractorVersion: TYPESCRIPT_LOGIC_EXTRACTOR_VERSION,
    javaCfgExtractorVersion: profile === "typescript" ? null : JAVA_LOGIC_EXTRACTOR_VERSION,
    springExtractorVersion: profile === "spring" ? JAVA_SPRING_EXTRACTOR_VERSION : null };
}
export function supportedVersions(run: LogicVersions): boolean {
  return run.schemaVersion === LOGIC_SCHEMA_VERSION && run.pipelineVersion === LOGIC_PIPELINE_VERSION &&
    run.typescriptExtractorVersion === TYPESCRIPT_LOGIC_EXTRACTOR_VERSION &&
    (run.javaCfgExtractorVersion === null || run.javaCfgExtractorVersion === JAVA_LOGIC_EXTRACTOR_VERSION) &&
    (run.springExtractorVersion === null || (run.javaCfgExtractorVersion === JAVA_LOGIC_EXTRACTOR_VERSION &&
      run.springExtractorVersion === JAVA_SPRING_EXTRACTOR_VERSION));
}
export function fileIdentity(run: LogicFileScope, file: ManifestFile, spring = false): LogicFileIdentity {
  const version = spring ? run.springExtractorVersion : file.language === "java" ? run.javaCfgExtractorVersion : run.typescriptExtractorVersion;
  requireInput(version && isHash(file.contentSha256) && isLogicSourcePath(file));
  return { repositoryId: run.repositoryId, snapshotId: run.snapshotId, logicRunId: run.id, fileId: file.fileId,
    relativePath: file.relativePath, contentSha256: file.contentSha256, language: file.language,
    schemaVersion: LOGIC_SCHEMA_VERSION, extractorVersion: version };
}

export function isLogicSourcePath(file: ManifestFile): boolean {
  return isSafeRelativePosixPath(file.relativePath) && file.relativePath.length <= LOGIC_LIMITS.pathLength &&
    (file.language === "java" ? /\.java$/i.test(file.relativePath) : file.language === "javascript" ? /\.jsx?$/i.test(file.relativePath) : /\.tsx?$/i.test(file.relativePath));
}

function validateLabels(fn: LogicFunctionResult, source: string) {
  for (const node of fn.graph?.nodes ?? []) {
    if (node.range === null) {
      requireInput(node.label === (node.kind === "entry" ? "Entry" : node.kind === "normal_exit" ? "Normal exit" : "Exceptional exit"));
      continue;
    }
    const start = node.range.start.offset, end = node.range.end.offset;
    let limit = Math.min(end, start + LOGIC_LIMITS.labelLength);
    const last = source.charCodeAt(limit - 1);
    if (limit < end && last >= 0xd800 && last <= 0xdbff) limit--;
    requireInput(node.label === source.slice(start, limit));
  }
}

function exactRange(value: unknown, index: LogicSourceIndex): LogicRange {
  object(value, ["start", "end"]);
  for (const point of [value.start, value.end]) {
    object(point, ["offset", "line", "column"]);
    requireInput(integer(point.offset, LOGIC_LIMITS.sourceBytesPerFile) && integer(point.line, LOGIC_LIMITS.sourceBytesPerFile + 1) && integer(point.column, LOGIC_LIMITS.sourceBytesPerFile + 1));
  }
  const range = value as unknown as LogicRange;
  index.validate(range);
  return range;
}
function diagnostics(value: unknown, index: LogicSourceIndex): JavaSyntaxDiagnostic[] {
  requireInput(Array.isArray(value) && value.length <= LOGIC_PERSISTENCE_LIMITS.diagnostics);
  const result: JavaSyntaxDiagnostic[] = value.map(item => {
    object(item, ["code", "range"]);
    requireInput(item.code === "syntax_error" || item.code === "missing_node" || item.code === "unsupported_syntax");
    return { code: item.code, range: exactRange(item.range, index) };
  });
  requireBudget(jsonBytes(result) <= LOGIC_LIMITS.responseBytesPerFunction);
  return result;
}
function usage(value: unknown, sourceBytes: number, functions: number): LogicFileUsage {
  validateLogicFileUsage(value as LogicFileUsage);
  const measured = value as LogicFileUsage;
  requireInput(measured.sourceBytes === sourceBytes && measured.functions === functions);
  return measured;
}

/** Reconstruct compact source spans to rederive every declaration and evidence ID,
 * mapping, receiver link and endpoint through the shared M12 normalizer. */
function springDraft(value: Record<string, unknown>, index: LogicSourceIndex, astVisitBound: number) {
  const codes = reasons(value.reasons, SPRING_REASONS); coverage(value.coverage, codes);
  requireInput(Array.isArray(value.declarations) && Array.isArray(value.evidence) && value.declarations.length + value.evidence.length <= 512 &&
    Array.isArray(value.endpoints) && value.endpoints.length <= LOGIC_LIMITS.functionsPerFile);
  const diag = diagnostics(value.diagnostics, index);
  if (value.coverage === "unsupported") {
    requireInput(value.declarations.length === 0 && value.evidence.length === 0 && value.endpoints.length === 0 && codes.length === 1 && JAVA_REASONS.some(code => code === codes[0]));
    return { reason: codes[0], declarations: [], diagnostics: diag.map(d => ({ code: d.code, span: [d.range.start.offset, d.range.end.offset] })) };
  }
  requireInput(diag.length === 0);
  const span = (range: unknown) => { const valid = exactRange(range, index); return [valid.start.offset, valid.end.offset]; };
  const optionalSpan = (range: unknown) => range === null ? null : span(range);
  const owners = new Map<string, number>();
  const declarations = value.declarations.map(d => {
    object(d, ["kind", "range", "nameRange", "body", "parameters", "signature", "definition", "id", "ownerId"]);
    requireInput(isHash(d.id) && !owners.has(d.id));
    const declaration = span(d.range); owners.set(d.id, declaration[0]);
    return { kind: d.kind, span: declaration, name: span(d.nameRange), body: optionalSpan(d.body), parameters: optionalSpan(d.parameters) };
  });
  const nameSpan = (name: unknown) => { requireInput(name !== null && typeof name === "object" && "range" in name); return span(name.range); };
  const evidence = value.evidence.map(item => {
    requireInput(item && typeof item === "object" && isHash(item.ownerId) && owners.has(item.ownerId));
    let parts: (number[] | null)[];
    switch (item.kind) {
      case "annotation": parts = [nameSpan(item.name), optionalSpan(item.arguments)]; break;
      case "field": case "parameter": parts = [span(item.name), nameSpan(item.type)]; break;
      case "base": parts = [nameSpan(item.name)]; break;
      case "assignment": parts = [span(item.left), span(item.right), span(item.operator)]; break;
      case "shadow": parts = [span(item.name)]; break;
      case "call":
        requireInput(integer(item.argumentCount, astVisitBound));
        parts = [span(item.name), optionalSpan(item.receiver), span(item.arguments)]; break;
      default: throw new InvalidLogicInput();
    }
    return { kind: item.kind, span: span(item.range), owner: owners.get(item.ownerId), parts, count: item.kind === "call" ? item.argumentCount : null };
  });
  return { reason: null, declarations, diagnostics: [], coverageReasons: codes.includes("unsupported_syntax") ? ["unsupported_syntax"] : [], evidence };
}

function validateSpring(value: unknown, expected: LogicFileIdentity, source: string, index: LogicSourceIndex): SpringEvidenceResult {
  object(value, ["file", "coverage", "reasons", "declarations", "evidence", "endpoints", "diagnostics", "usage"]);
  requireInput(isDeepStrictEqual(value.file, expected) && Array.isArray(value.declarations));
  const measured = usage(value.usage, Buffer.byteLength(source), value.declarations.filter(row => row?.definition !== null).length);
  requireBudget(jsonBytes(value) <= LOGIC_LIMITS.responseBytesPerFunction);
  const draft = springDraft(value, index, measured.astNodesVisited);
  const canonical = normalizeSpringEvidence({ ...draft, astNodesVisited: measured.astNodesVisited }, expected, source, measured.elapsedMs);
  requireInput(isDeepStrictEqual(canonical, value));
  return canonical;
}

function validateStoredSpring(value: unknown, expected: LogicFileIdentity, source: string, index: LogicSourceIndex,
  astVisitBound: number): SpringEvidencePayload {
  object(value, ["coverage", "reasons", "envelope"]);
  const envelope = value.envelope;
  object(envelope, ["declarations", "evidence", "endpoints", "diagnostics"]);
  // PostgreSQL additionally enforces the canonical JSONB text ceiling. The stored
  // envelope contains no per-mode usage, so do not re-create a response to size it.
  requireBudget(jsonBytes(envelope) <= LOGIC_LIMITS.responseBytesPerFunction);
  const payload = { ...envelope, coverage: value.coverage, reasons: value.reasons };
  const canonical = normalizeStoredSpringEvidence(springDraft(payload, index, astVisitBound), expected, source);
  requireInput(isDeepStrictEqual(canonical, payload));
  return canonical;
}

function outcome(file: FileSource, run: LogicFileScope, reason: string): ValidatedFile {
  const spring = file.language === "java" && run.springExtractorVersion !== null;
  return { manifest: file, coverage: "unsupported", reasons: [reason], functions: [], diagnostics: [], springCoverage: spring ? "unsupported" : null,
    springReasons: spring ? [reason] : [], springEvidence: null, usage: { sourceBytes: 0, astNodesVisited: 0, functions: 0, elapsedMs: 0 }, functionBytes: 0, resultBytes: 0 };
}

function validateFile(input: LogicFileInput | StoredLogicFileInput, file: FileSource, run: LogicFileScope): ValidatedFile {
  requireInput(input.fileId === file.fileId && input.ordinal === file.ordinal && input.contentSha256 === file.contentSha256);
  const pathSafe = isLogicSourcePath(file);
  if (file.source !== null) requireInput(file.source.isWellFormed() && !file.source.includes("\0") &&
    createHash("sha256").update(file.source).digest("hex") === file.contentSha256 && Buffer.byteLength(file.source) === file.storedBytes);
  if (input.kind === "skipped") {
    object(input, ["fileId", "ordinal", "contentSha256", "kind", "reason"]);
    requireInput((input.reason === "resource_limit" && file.storedBytes !== null) || (input.reason === "source_unavailable" && file.storedBytes === null) ||
      (input.reason === "invalid_source" && !pathSafe));
    return outcome(file, run, input.reason);
  }
  requireInput((input.kind === "extracted" || input.kind === "stored") && pathSafe && file.source !== null && file.storedBytes !== null);
  const stored = input.kind === "stored";
  object(input, ["fileId", "ordinal", "contentSha256", "kind", "cfg", "spring", ...(stored ? ["usage"] : [])]);
  const expected = fileIdentity(run, file);
  const source = file.source; validateLogicFileIdentity(expected, source);
  const index = new LogicSourceIndex(source);
  const cfg = input.cfg;
  object(cfg, ["coverage", "reasons", "functions", ...(file.language === "java" ? ["diagnostics"] : []), ...(!stored ? ["usage"] : [])]);
  const codes = reasons(cfg.reasons, file.language === "java" ? CFG_REASONS : LOGIC_REASONS); coverage(cfg.coverage, codes);
  requireInput(Array.isArray(cfg.functions) && cfg.functions.length <= LOGIC_LIMITS.functionsPerFile);
  const measured = usage(stored ? input.usage : cfg.usage, Buffer.byteLength(source), cfg.functions.length);
  const seen = new Set<string>();
  const functions = cfg.functions.map(item => {
    const fn = validateLogicResult(item, source); requireInput(isDeepStrictEqual(fn.file, expected) && !seen.has(fn.definition.id));
    seen.add(fn.definition.id); requireInput(fn.reasons.every(reason => codes.includes(reason))); validateLabels(fn, source); return fn;
  }).sort((a, b) => a.definition.declaration.start.offset - b.definition.declaration.start.offset || (a.definition.id < b.definition.id ? -1 : a.definition.id > b.definition.id ? 1 : 0));
  requireInput(cfg.coverage === "complete" ? functions.every(fn => fn.coverage === "complete") :
    cfg.coverage === "partial" ? functions.some(fn => fn.graph !== null) : functions.every(fn => fn.graph === null));
  const diag = file.language === "java" ? diagnostics(cfg.diagnostics, index) : [];
  requireInput(diag.length === 0 || (cfg.coverage === "unsupported" && functions.length === 0));
  if (file.language === "java") requireBudget(jsonBytes(cfg) <= LOGIC_LIMITS.responseBytesPerFunction);
  const wantsSpring = file.language === "java" && run.springExtractorVersion !== null;
  requireInput(wantsSpring === (input.spring !== null));
  const deferredSpring = wantsSpring && input.spring !== null && typeof input.spring === "object" && "kind" in input.spring;
  if (deferredSpring) {
    object(input.spring, ["kind", "reason"]);
    requireInput(input.spring.kind === "skipped" && input.spring.reason === "resource_limit");
  }
  let spring: SpringEvidencePayload | null = null;
  let springUsage: LogicFileUsage | null = null;
  if (wantsSpring && !deferredSpring) {
    const springIdentity = fileIdentity(run, file, true);
    if (stored) spring = validateStoredSpring(input.spring, springIdentity, source, index, measured.astNodesVisited);
    else {
      const response = validateSpring(input.spring, springIdentity, source, index);
      spring = response;
      springUsage = response.usage;
    }
  }
  // Stored measurements are already combined. They supply a call-count upper
  // bound and remain exact; individual mode measurements are unavailable.
  const combined: LogicFileUsage = stored ? measured : {
    sourceBytes: measured.sourceBytes, astNodesVisited: measured.astNodesVisited + (springUsage?.astNodesVisited ?? 0),
    functions: functions.length, elapsedMs: measured.elapsedMs + (springUsage?.elapsedMs ?? 0) };
  requireBudget(combined.astNodesVisited <= LOGIC_LIMITS.astNodesPerFile && combined.elapsedMs <= LOGIC_LIMITS.elapsedMsPerFile);
  const springEvidence = spring ? { declarations: spring.declarations, evidence: spring.evidence, endpoints: spring.endpoints, diagnostics: spring.diagnostics } : null;
  const functionBytes = functions.reduce((total, fn) => total + jsonBytes(fn), 0);
  const resultBytes = functionBytes + (springEvidence ? jsonBytes(springEvidence) : 0) + (diag.length ? jsonBytes(diag) : 0);
  requireBudget(resultBytes <= LOGIC_LIMITS.resultBytesPerRun);
  return { manifest: file, coverage: cfg.coverage, reasons: codes, functions, diagnostics: diag, springCoverage: deferredSpring ? "unsupported" : spring?.coverage ?? null,
    springReasons: deferredSpring ? ["resource_limit"] : spring?.reasons ?? [], springEvidence, usage: combined, functionBytes, resultBytes };
}

export function validateFileInput(input: LogicFileInput, file: FileSource, run: LogicFileScope): ValidatedFile {
  requireInput(input.kind === "extracted" || input.kind === "skipped");
  return validateFile(input, file, run);
}

export function validateStoredFileInput(input: StoredLogicFileInput, file: FileSource, run: LogicFileScope): ValidatedFile {
  requireInput(input.kind === "stored" || input.kind === "skipped");
  return validateFile(input, file, run);
}

export function validateTotals(files: number, sourceBytes: number, astNodesVisited: number, functions: number, elapsedMs: number,
  functionBytes: number, resultBytes: number) {
  requireBudget(resultBytes <= LOGIC_LIMITS.resultBytesPerRun);
  try { validateLogicRunUsage({ files, sourceBytes, astNodesVisited, functions, elapsedMs, resultBytes: functionBytes }); }
  catch { throw new LogicBudgetExceeded(); }
}
