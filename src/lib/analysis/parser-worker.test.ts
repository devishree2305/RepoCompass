import { EventEmitter } from "node:events";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PARSER_WORKER_LIMITS, ParserWorkerClient } from "./parser-worker";
import { ParserError, type ParseSummary } from "./types";

const fixture = join(process.cwd(), "src", "lib", "analysis", "parser-worker-fixture.cjs");
const fixtureFactory = () => new Worker(fixture, { env: {} }) as never;

class ScriptedWorker extends EventEmitter {
  constructor(private readonly onPost: (message: { id: number; fileName: string; sourceText: string }, respond: (value: unknown) => void) => void) {
    super();
  }

  postMessage(value: { id: number; fileName: string; sourceText: string }): void {
    this.onPost(value, (response) => this.emit("message", response));
  }

  async terminate(): Promise<number> {
    this.emit("exit", 1);
    return 1;
  }
}

function fakeSummary(name: string): ParseSummary {
  return {
    language: "typescript",
    scriptKind: "ts",
    symbols: [{ kind: "variable", name, export: { declarationModifier: false, default: false, exportedNames: [] }, range: { start: { offset: 0, line: 1, column: 1 }, end: { offset: name.length, line: 1, column: name.length + 1 } } }],
    moduleReferences: [],
    diagnostics: [],
    astNodesVisited: 1,
    traversalTruncated: false,
    symbolsTruncated: false,
    moduleReferencesTruncated: false,
    bindingsTruncated: false,
    boundedValuesTruncated: false,
    diagnosticsTruncated: false,
    resultTruncated: false,
  };
}

describe("parser worker-thread prototype", () => {
  it("resolves the production CommonJS worker entry from the application root", async () => {
    const client = new ParserWorkerClient();
    try {
      const result = await client.parse({ fileName: "production.ts", sourceText: "const packaged = true;" });
      expect(result.symbols[0]?.name).toBe("packaged");
    } finally {
      await client.dispose();
    }
  });

  it("accepts source-consistent UTF-16 ranges with a BOM and CRLF lines", async () => {
    const client = new ParserWorkerClient();
    try {
      const result = await client.parse({ fileName: "coordinates.ts", sourceText: '\uFEFFconst marker = "🧭";\r\nfunction next() {}' });
      expect(result.symbols.find(({ name }) => name === "next")?.range.start).toMatchObject({ line: 2, column: 1 });
    } finally {
      await client.dispose();
    }
  });

  it("parses off the main thread and returns a bounded structured result", async () => {
    const client = new ParserWorkerClient(fixtureFactory);
    try {
      let eventLoopRan = false;
      const parsing = client.parse({ fileName: "sample.ts", sourceText: "__fixture_delay__" });
      setTimeout(() => { eventLoopRan = true; }, 10);
      const result = await parsing;
      expect(eventLoopRan).toBe(true);
      expect(result.symbols[0]?.name).toBe("ready");
      expect(JSON.stringify(result).length).toBeLessThan(256 * 1024);
    } finally {
      await client.dispose();
    }
  });

  it("terminates a timed-out worker and creates a replacement for the next request", async () => {
    let workers = 0;
    const client = new ParserWorkerClient(() => { workers += 1; return fixtureFactory(); }, DEFAULT_PARSER_WORKER_LIMITS.timeoutMs);
    try {
      await expect(client.parse({ fileName: "sample.ts", sourceText: "__fixture_timeout__" })).rejects.toMatchObject({ code: "parser_timeout" });
      const result = await client.parse({ fileName: "next.ts", sourceText: "const replacement = true;" });
      expect(result.symbols[0]?.name).toBe("replacement");
      expect(workers).toBe(2);
    } finally {
      await client.dispose();
    }
  });

  it("bounds accepted active and queued requests", async () => {
    const client = new ParserWorkerClient(fixtureFactory, 2_500, 1);
    try {
      const active = client.parse({ fileName: "slow.ts", sourceText: "__fixture_delay__" });
      await expect(client.parse({ fileName: "overflow.ts", sourceText: "const dropped = true;" })).rejects.toMatchObject({ code: "parser_queue_full" });
      await expect(active).resolves.toMatchObject({ symbols: [expect.objectContaining({ name: "ready" })] });
    } finally {
      await client.dispose();
    }
  });

  it("serializes concurrent requests, ignores stale replies, and clears completed timers", async () => {
    vi.useFakeTimers();
    let workers = 0;
    let activeMessages = 0;
    let maximumActiveMessages = 0;
    const client = new ParserWorkerClient(() => {
      workers += 1;
      return new ScriptedWorker((message, respond) => {
        activeMessages += 1;
        maximumActiveMessages = Math.max(maximumActiveMessages, activeMessages);
        queueMicrotask(() => {
          activeMessages -= 1;
          respond({ id: message.id - 100, ok: true, result: fakeSummary("stale") });
          respond({ id: message.id, ok: true, result: fakeSummary(message.sourceText) });
        });
      }) as never;
    });
    try {
      const first = client.parse({ fileName: "first.ts", sourceText: "first" });
      const second = client.parse({ fileName: "second.ts", sourceText: "second" });
      await expect(first).resolves.toMatchObject({ symbols: [expect.objectContaining({ name: "first" })] });
      await expect(second).resolves.toMatchObject({ symbols: [expect.objectContaining({ name: "second" })] });
      expect(maximumActiveMessages).toBe(1);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(client.parse({ fileName: "third.ts", sourceText: "third" })).resolves.toMatchObject({ symbols: [expect.objectContaining({ name: "third" })] });
      expect(workers).toBe(1);
    } finally {
      await client.dispose();
      vi.useRealTimers();
    }
  });

  it("rejects malformed nested worker output with a fixed parser error", async () => {
    const client = new ParserWorkerClient(() => new ScriptedWorker((message, respond) => {
      respond({ id: message.id, ok: true, result: { ...fakeSummary("bad"), symbols: [null] } });
    }) as never);
    try {
      await expect(client.parse({ fileName: "sample.ts", sourceText: "source" })).rejects.toMatchObject({ code: "parser_failure" });
    } finally {
      await client.dispose();
    }
  });

  it("rejects worker envelopes with unexpected protocol fields", async () => {
    const client = new ParserWorkerClient(() => new ScriptedWorker((message, respond) => {
      respond({ id: message.id, ok: true, result: fakeSummary("x"), diagnostic: "unexpected" });
    }) as never);
    try {
      await expect(client.parse({ fileName: "sample.ts", sourceText: "x" })).rejects.toMatchObject({ code: "parser_failure" });
    } finally {
      await client.dispose();
    }
  });

  it("rejects worker summaries that do not match the requested file kind or contain out-of-source diagnostics", async () => {
    const wrongKind = new ParserWorkerClient(() => new ScriptedWorker((message, respond) => {
      respond({ id: message.id, ok: true, result: fakeSummary("x") });
    }) as never);
    await expect(wrongKind.parse({ fileName: "source.js", sourceText: "x" })).rejects.toMatchObject({ code: "parser_failure" });
    await wrongKind.dispose();

    const badDiagnostic = new ParserWorkerClient(() => new ScriptedWorker((message, respond) => {
      respond({ id: message.id, ok: true, result: { ...fakeSummary("x"), diagnostics: [{ code: 1000, start: 9, length: 2 }] } });
    }) as never);
    await expect(badDiagnostic.parse({ fileName: "source.ts", sourceText: "x" })).rejects.toMatchObject({ code: "parser_failure" });
    await badDiagnostic.dispose();

    const badCoordinates = new ParserWorkerClient(() => new ScriptedWorker((message, respond) => {
      respond({ id: message.id, ok: true, result: {
        ...fakeSummary("x"),
        symbols: [{ ...fakeSummary("x").symbols[0]!, range: {
          start: { offset: 0, line: 1, column: 2 }, end: { offset: 1, line: 1, column: 2 },
        } }],
      } });
    }) as never);
    await expect(badCoordinates.parse({ fileName: "source.ts", sourceText: "x" })).rejects.toMatchObject({ code: "parser_failure" });
    await badCoordinates.dispose();
  });

  it("rejects an aggregate worker response over the serialized byte limit", async () => {
    const tooLarge = {
      ...fakeSummary("x"),
      symbols: Array.from({ length: 30 }, (_, index) => ({
        ...fakeSummary(`s${index}`).symbols[0]!,
        export: { declarationModifier: false, default: false, exportedNames: Array.from({ length: 100 }, () => "n".repeat(120)) },
      })),
    };
    const client = new ParserWorkerClient(() => new ScriptedWorker((message, respond) => {
      respond({ id: message.id, ok: true, result: tooLarge });
    }) as never);
    try {
      await expect(client.parse({ fileName: "source.ts", sourceText: "x" })).rejects.toMatchObject({ code: "parser_failure" });
    } finally {
      await client.dispose();
    }
  });

  it("cancels active and queued requests on disposal and terminates the worker", async () => {
    let terminated = 0;
    const client = new ParserWorkerClient(() => {
      const worker = new ScriptedWorker(() => undefined);
      const terminate = worker.terminate.bind(worker);
      worker.terminate = async () => { terminated += 1; return terminate(); };
      return worker as never;
    });
    const active = client.parse({ fileName: "active.ts", sourceText: "active" });
    const queued = client.parse({ fileName: "queued.ts", sourceText: "queued" });
    const activeAssertion = expect(active).rejects.toMatchObject({ code: "parser_unavailable" });
    const queuedAssertion = expect(queued).rejects.toMatchObject({ code: "parser_unavailable" });
    await client.dispose();
    await Promise.all([activeAssertion, queuedAssertion]);
    expect(terminated).toBe(1);
  });

  it("cleans pending requests on worker failure and replaces the failed worker", async () => {
    let workers = 0;
    const client = new ParserWorkerClient(() => { workers += 1; return fixtureFactory(); });
    try {
      const active = client.parse({ fileName: "sample.ts", sourceText: "__fixture_exit__" });
      const pending = client.parse({ fileName: "queued.ts", sourceText: "const queued = true;" });
      await expect(active).rejects.toMatchObject({ code: "parser_unavailable" });
      await expect(pending).rejects.toMatchObject({ code: "parser_unavailable" });
      const parsed = await client.parse({ fileName: "next.ts", sourceText: "const recovered = true;" });
      expect(parsed.symbols[0]?.name).toBe("recovered");
      expect(workers).toBe(2);
    } finally {
      await client.dispose();
    }
  });

  it("rejects new work after dispose and validates source before posting", async () => {
    const client = new ParserWorkerClient(fixtureFactory);
    await client.dispose();
    await expect(client.parse({ fileName: "sample.ts", sourceText: "const x = 1;" })).rejects.toBeInstanceOf(ParserError);
  });
});
