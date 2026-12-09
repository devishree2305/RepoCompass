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

interface WorkerMessage { id: number; ok: boolean; result?: ParseSummary }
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
    if (!message.ok || !isParseSummary(message.result, request.sourceText.length)) {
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

function isParseSummary(value: unknown, sourceLength: number): value is ParseSummary {
  if (!value || typeof value !== "object") return false;
  const result = value as Partial<ParseSummary>;
  if (!hasOnlyKeys(value, ["language", "scriptKind", "declarations", "moduleReferences", "diagnostics", "astNodesVisited", "traversalTruncated", "declarationsTruncated", "moduleReferencesTruncated", "diagnosticsTruncated"])) return false;
  if ((result.language !== "javascript" && result.language !== "typescript")
    || (result.scriptKind !== "js" && result.scriptKind !== "jsx" && result.scriptKind !== "ts" && result.scriptKind !== "tsx")
    || ((result.scriptKind === "js" || result.scriptKind === "jsx") !== (result.language === "javascript"))
    || !Array.isArray(result.declarations) || result.declarations.length > 200
    || !result.declarations.every((entry) => isDeclaration(entry, sourceLength))
    || !Array.isArray(result.moduleReferences) || result.moduleReferences.length > 200
    || !result.moduleReferences.every((entry) => isModuleReference(entry, sourceLength))
    || !Array.isArray(result.diagnostics) || result.diagnostics.length > 50
    || !result.diagnostics.every(isDiagnostic)
    || !Number.isInteger(result.astNodesVisited) || result.astNodesVisited! < 0 || result.astNodesVisited! > 200_000
    || typeof result.traversalTruncated !== "boolean"
    || typeof result.declarationsTruncated !== "boolean"
    || typeof result.moduleReferencesTruncated !== "boolean"
    || typeof result.diagnosticsTruncated !== "boolean") return false;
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

function isPosition(value: unknown, sourceLength: number): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["offset", "line", "column"])) return false;
  const position = value as { offset?: unknown; line?: unknown; column?: unknown };
  return Number.isInteger(position.offset) && (position.offset as number) >= 0 && (position.offset as number) <= sourceLength
    && Number.isInteger(position.line) && (position.line as number) >= 1 && (position.line as number) <= sourceLength + 1
    && Number.isInteger(position.column) && (position.column as number) >= 1 && (position.column as number) <= sourceLength + 1;
}

function isRange(value: unknown, sourceLength: number): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["start", "end"])) return false;
  const range = value as { start?: unknown; end?: unknown };
  if (!isPosition(range.start, sourceLength) || !isPosition(range.end, sourceLength)) return false;
  const start = range.start as { offset: number; line: number; column: number };
  const end = range.end as { offset: number; line: number; column: number };
  return end.offset >= start.offset && (end.line > start.line || (end.line === start.line && end.column >= start.column));
}

function isDeclaration(value: unknown, sourceLength: number): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["kind", "name", "range"])) return false;
  const declaration = value as { kind?: unknown; name?: unknown; range?: unknown };
  return ["function", "class", "interface", "type", "enum", "variable"].includes(String(declaration.kind))
    && typeof declaration.name === "string" && declaration.name.length > 0 && declaration.name.length <= 120
    && isRange(declaration.range, sourceLength);
}

function isModuleReference(value: unknown, sourceLength: number): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["kind", "specifier", "range"])) return false;
  const reference = value as { kind?: unknown; specifier?: unknown; range?: unknown };
  return ["import", "re-export", "dynamic-import"].includes(String(reference.kind))
    && typeof reference.specifier === "string" && reference.specifier.length <= 256
    && isRange(reference.range, sourceLength);
}

function isDiagnostic(value: unknown): boolean {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["code", "start", "length"])) return false;
  const diagnostic = value as { code?: unknown; start?: unknown; length?: unknown };
  const validNullableInteger = (item: unknown) => item === null || (Number.isInteger(item) && (item as number) >= 0 && (item as number) <= 256 * 1024);
  return Number.isInteger(diagnostic.code) && (diagnostic.code as number) > 0
    && validNullableInteger(diagnostic.start) && validNullableInteger(diagnostic.length);
}
