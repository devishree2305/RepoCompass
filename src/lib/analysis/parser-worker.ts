import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { ParserError, type ParseSummary, type RepositoryParser } from "./types";

export const DEFAULT_PARSER_WORKER_LIMITS = Object.freeze({
  maxSourceBytes: 256 * 1024,
  maxPendingRequests: 8,
  timeoutMs: 2_500,
  maxOldGenerationSizeMb: 96,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4,
});

interface WorkerMessage { id?: unknown; ok?: unknown; result?: unknown }
interface WorkerLike {
  on(event: "message", listener: (message: WorkerMessage) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (code: number) => void): this;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
}
type WorkerFactory = () => WorkerLike;

interface PendingRequest {
  id: number;
  fileName: string;
  sourceText: string;
  resolve: (summary: ParseSummary) => void;
  reject: (error: ParserError) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const SUPPORTED_FILE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;

function createDefaultWorker(): WorkerLike {
  // Keep this file as a traced CommonJS asset; it must remain present beside the deployed source tree.
  const entry = join(process.cwd(), "src", "lib", "analysis", "typescript-parser-worker.cjs");
  return new Worker(entry, {
    env: {},
    resourceLimits: {
      maxOldGenerationSizeMb: DEFAULT_PARSER_WORKER_LIMITS.maxOldGenerationSizeMb,
      maxYoungGenerationSizeMb: DEFAULT_PARSER_WORKER_LIMITS.maxYoungGenerationSizeMb,
      stackSizeMb: DEFAULT_PARSER_WORKER_LIMITS.stackSizeMb,
    },
    execArgv: [],
    stdout: false,
    stderr: false,
  }) as unknown as WorkerLike;
}

export class ParserWorkerClient implements RepositoryParser {
  private worker: WorkerLike | null = null;
  private active: PendingRequest | null = null;
  private readonly queue: PendingRequest[] = [];
  private nextId = 1;
  private disposed = false;

  private failureInProgress = false;

  private readonly workerFactory: WorkerFactory;
  private readonly timeoutMs: number;
  private readonly maxPendingRequests: number;

  constructor(
    workerFactory: WorkerFactory = createDefaultWorker,
    timeoutMs: number = DEFAULT_PARSER_WORKER_LIMITS.timeoutMs,
    maxPendingRequests: number = DEFAULT_PARSER_WORKER_LIMITS.maxPendingRequests,
  ) {
    this.workerFactory = workerFactory;
    this.timeoutMs = Number.isFinite(timeoutMs)
      ? Math.min(DEFAULT_PARSER_WORKER_LIMITS.timeoutMs, Math.max(1, Math.floor(timeoutMs)))
      : DEFAULT_PARSER_WORKER_LIMITS.timeoutMs;
    this.maxPendingRequests = Number.isFinite(maxPendingRequests)
      ? Math.min(DEFAULT_PARSER_WORKER_LIMITS.maxPendingRequests, Math.max(1, Math.floor(maxPendingRequests)))
      : DEFAULT_PARSER_WORKER_LIMITS.maxPendingRequests;
  }

  parse(input: { fileName: string; sourceText: string }): Promise<ParseSummary> {
    if (this.disposed) return Promise.reject(new ParserError("parser_unavailable"));
    if (!input || typeof input.fileName !== "string" || input.fileName.length > 512
      || typeof input.sourceText !== "string" || !SUPPORTED_FILE.test(input.fileName)
      || Buffer.byteLength(input.sourceText, "utf8") > DEFAULT_PARSER_WORKER_LIMITS.maxSourceBytes) {
      return Promise.reject(new ParserError("invalid_source"));
    }
    if (this.queue.length + (this.active ? 1 : 0) >= this.maxPendingRequests) {
      return Promise.reject(new ParserError("parser_queue_full"));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, ...input, resolve, reject, timer: null });
      this.dispatch();
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const error = new ParserError("parser_unavailable");
    if (this.active) this.finishActive(error);
    for (const request of this.queue.splice(0)) request.reject(error);
    await this.stopWorker();
  }

  private dispatch(): void {
    if (this.disposed || this.failureInProgress || this.active || this.queue.length === 0) return;
    try {
      this.worker ??= this.createWorker();
      const request = this.queue.shift();
      if (!request) return;
      this.active = request;
      request.timer = setTimeout(() => {
        void this.failWorker(new ParserError("parser_timeout"));
      }, this.timeoutMs);
      this.worker.postMessage({ id: request.id, fileName: request.fileName, sourceText: request.sourceText });
    } catch {
      void this.failWorker(new ParserError("parser_unavailable"));
    }
  }

  private createWorker(): WorkerLike {
    const worker = this.workerFactory();
    worker.on("message", (message) => this.onMessage(message));
    worker.on("error", () => { void this.failWorker(new ParserError("parser_unavailable")); });
    worker.on("exit", (code) => {
      if (this.worker === worker && (code !== 0 || this.active)) void this.failWorker(new ParserError("parser_unavailable"));
    });
    return worker;
  }

  private onMessage(message: WorkerMessage): void {
    const request = this.active;
    if (!request || message?.id !== request.id) return;
    if (!isWorkerEnvelope(message) || message.ok !== true || !isParseSummary(message.result, request.sourceText, request.fileName)) {
      void this.failWorker(new ParserError("parser_failure"));
      return;
    }
    this.clearTimer(request);
    this.active = null;
    request.resolve(message.result);
    this.dispatch();
  }

  private async failWorker(error: ParserError): Promise<void> {
    if (this.failureInProgress) return;
    this.failureInProgress = true;
    const active = this.active;
    const queued = this.queue.splice(0);
    if (active) this.finishActive(error);
    for (const request of queued) request.reject(error);
    await this.stopWorker();
    this.failureInProgress = false;
    this.dispatch();
  }

  private finishActive(error: ParserError): void {
    if (!this.active) return;
    this.clearTimer(this.active);
    this.active.reject(error);
    this.active = null;
  }

  private clearTimer(request: PendingRequest): void {
    if (request.timer) clearTimeout(request.timer);
    request.timer = null;
  }

  private async stopWorker(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.terminate().catch(() => -1);
  }
}

function isWorkerEnvelope(value: unknown): value is { id: number; ok: boolean; result?: unknown } {
  if (!value || typeof value !== "object") return false;
  const envelope = value as { id?: unknown; ok?: unknown; result?: unknown };
  const keys = Object.keys(value);
  if (!Number.isSafeInteger(envelope.id) || typeof envelope.ok !== "boolean") return false;
  if (envelope.ok) return keys.length === 3 && keys.includes("id") && keys.includes("ok") && keys.includes("result");
  return keys.length === 2 && keys.includes("id") && keys.includes("ok");
}

function isParseSummary(value: unknown, sourceText: string, fileName: string): value is ParseSummary {
  if (!value || typeof value !== "object") return false;
  const result = value as Partial<ParseSummary>;
  if (!hasOnlyKeys(value, ["language", "scriptKind", "symbols", "moduleReferences", "diagnostics", "astNodesVisited", "traversalTruncated", "symbolsTruncated", "moduleReferencesTruncated", "bindingsTruncated", "boundedValuesTruncated", "diagnosticsTruncated", "resultTruncated"])) return false;
  const expected = expectedParserKind(fileName);
  if (!expected || result.scriptKind !== expected.scriptKind || result.language !== expected.language) return false;
  const lineStarts = getLineStarts(sourceText);
  if ((result.language !== "javascript" && result.language !== "typescript")
    || (result.scriptKind !== "js" && result.scriptKind !== "jsx" && result.scriptKind !== "ts" && result.scriptKind !== "tsx")
    || ((result.scriptKind === "js" || result.scriptKind === "jsx") !== (result.language === "javascript"))
    || !Array.isArray(result.symbols) || result.symbols.length > 300
    || !result.symbols.every((entry) => isSymbol(entry, sourceText, lineStarts))
    || !Array.isArray(result.moduleReferences) || result.moduleReferences.length > 200
    || !result.moduleReferences.every((entry) => isModuleReference(entry, sourceText, lineStarts))
    || !Array.isArray(result.diagnostics) || result.diagnostics.length > 50
    || !result.diagnostics.every((entry) => isDiagnostic(entry, sourceText.length))
    || !Number.isInteger(result.astNodesVisited) || result.astNodesVisited! < 0 || result.astNodesVisited! > 200_000
    || typeof result.traversalTruncated !== "boolean"
    || typeof result.symbolsTruncated !== "boolean"
    || typeof result.moduleReferencesTruncated !== "boolean"
    || typeof result.bindingsTruncated !== "boolean"
    || typeof result.boundedValuesTruncated !== "boolean"
    || typeof result.diagnosticsTruncated !== "boolean") return false;
  if (typeof result.resultTruncated !== "boolean") return false;
  const bindingCount = result.moduleReferences.reduce((total, reference) => total + reference.bindings.length, 0);
  if (bindingCount > 200) return false;
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8") <= 256 * 1024;
  } catch {
    return false;
  }
}

function hasOnlyKeys(value: object, allowed: string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

function hasAllowedKeys(value: object, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}

function getLineStarts(sourceText: string): number[] {
  const starts = [0];
  for (let index = 0; index < sourceText.length; index += 1) {
    const code = sourceText.charCodeAt(index);
    if (code === 13) {
      if (sourceText.charCodeAt(index + 1) === 10) index += 1;
      starts.push(index + 1);
    } else if (code === 10 || code === 0x2028 || code === 0x2029) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function isPosition(value: unknown, sourceText: string, lineStarts: readonly number[]): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["offset", "line", "column"])) return false;
  const position = value as { offset?: unknown; line?: unknown; column?: unknown };
  if (!Number.isInteger(position.offset) || (position.offset as number) < 0 || (position.offset as number) > sourceText.length
    || !Number.isInteger(position.line) || !Number.isInteger(position.column)) return false;
  const offset = position.offset as number;
  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (lineStarts[middle] <= offset) low = middle + 1;
    else high = middle;
  }
  const lineIndex = low - 1;
  return position.line === lineIndex + 1 && position.column === offset - lineStarts[lineIndex] + 1;
}

function isRange(value: unknown, sourceText: string, lineStarts: readonly number[]): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["start", "end"])) return false;
  const range = value as { start?: unknown; end?: unknown };
  if (!isPosition(range.start, sourceText, lineStarts) || !isPosition(range.end, sourceText, lineStarts)) return false;
  const start = range.start as { offset: number; line: number; column: number };
  const end = range.end as { offset: number; line: number; column: number };
  return end.offset >= start.offset && (end.line > start.line || (end.line === start.line && end.column >= start.column));
}

function isSymbol(value: unknown, sourceText: string, lineStarts: readonly number[]): boolean {
  if (!value || typeof value !== "object" || !hasAllowedKeys(value, ["kind", "name", "export", "range"], ["enclosing"])) return false;
  const symbol = value as { kind?: unknown; name?: unknown; enclosing?: unknown; export?: unknown; range?: unknown };
  const kinds = ["function", "class", "method", "constructor", "interface", "type", "enum", "variable"];
  if (!kinds.includes(String(symbol.kind)) || typeof symbol.name !== "string" || symbol.name.length === 0 || symbol.name.length > 120
    || !isRange(symbol.range, sourceText, lineStarts) || !isExportInfo(symbol.export)) return false;
  if (symbol.enclosing === undefined) return true;
  if (!symbol.enclosing || typeof symbol.enclosing !== "object" || !hasOnlyKeys(symbol.enclosing, ["name", "kind"])) return false;
  const enclosing = symbol.enclosing as { name?: unknown; kind?: unknown };
  return typeof enclosing.name === "string" && enclosing.name.length > 0 && enclosing.name.length <= 120 && kinds.includes(String(enclosing.kind));
}

function isExportInfo(value: unknown): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["declarationModifier", "default", "exportedNames"])) return false;
  const info = value as { declarationModifier?: unknown; default?: unknown; exportedNames?: unknown };
  return typeof info.declarationModifier === "boolean" && typeof info.default === "boolean"
    && Array.isArray(info.exportedNames) && info.exportedNames.length <= 200
    && info.exportedNames.every((name) => typeof name === "string" && name.length > 0 && name.length <= 120);
}

function isModuleReference(value: unknown, sourceText: string, lineStarts: readonly number[]): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["kind", "specifier", "specifierTruncated", "typeOnly", "bindings", "range"])) return false;
  const reference = value as { kind?: unknown; specifier?: unknown; specifierTruncated?: unknown; typeOnly?: unknown; bindings?: unknown; range?: unknown };
  const kinds = ["import", "re-export", "local-export", "local-alias", "export-all", "dynamic-import", "computed-import", "require", "nonliteral-require", "import-equals", "import-type"];
  return kinds.includes(String(reference.kind))
    && (reference.specifier === null || (typeof reference.specifier === "string" && reference.specifier.length <= 256))
    && typeof reference.specifierTruncated === "boolean"
    && (!reference.specifierTruncated || reference.specifier === null)
    && typeof reference.typeOnly === "boolean"
    && Array.isArray(reference.bindings) && reference.bindings.length <= 100
    && reference.bindings.every(isModuleBinding)
    && isRange(reference.range, sourceText, lineStarts);
}

function isModuleBinding(value: unknown): boolean {
  if (!value || typeof value !== "object" || !hasAllowedKeys(value, ["kind"], ["typeOnly", "imported", "local", "exported"])) return false;
  const binding = value as { kind?: unknown; typeOnly?: unknown; imported?: unknown; local?: unknown; exported?: unknown };
  if (!["default", "named", "namespace", "side-effect", "all"].includes(String(binding.kind))) return false;
  for (const text of [binding.imported, binding.local, binding.exported]) {
    if (text !== undefined && (typeof text !== "string" || text.length === 0 || text.length > 120)) return false;
  }
  return binding.typeOnly === undefined || typeof binding.typeOnly === "boolean";
}

function isDiagnostic(value: unknown, sourceLength: number): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["code", "start", "length"])) return false;
  const diagnostic = value as { code?: unknown; start?: unknown; length?: unknown };
  const validNullableInteger = (item: unknown) => item === null || (Number.isInteger(item) && (item as number) >= 0 && (item as number) <= sourceLength);
  return Number.isSafeInteger(diagnostic.code) && (diagnostic.code as number) > 0 && (diagnostic.code as number) <= 100_000
    && validNullableInteger(diagnostic.start) && validNullableInteger(diagnostic.length)
    && (diagnostic.start === null || diagnostic.length === null || (diagnostic.start as number) + (diagnostic.length as number) <= sourceLength);
}

function expectedParserKind(fileName: string): { language: string; scriptKind: string } | null {
  const extension = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
  if ([".js", ".mjs", ".cjs"].includes(extension)) return { language: "javascript", scriptKind: "js" };
  if (extension === ".jsx") return { language: "javascript", scriptKind: "jsx" };
  if ([".ts", ".mts", ".cts"].includes(extension)) return { language: "typescript", scriptKind: "ts" };
  if (extension === ".tsx") return { language: "typescript", scriptKind: "tsx" };
  return null;
}
