import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExplanationRequest, RetrievalResult } from "./contracts";
import { createFakeProvider, type Provider } from "./provider";
import { createExplanationHandler } from "./service";

const repositoryId = "de305d54-75b4-431b-adb2-eb6b9e546014";
const snapshotId = "123e4567-e89b-12d3-a456-426614174001";
const analysisRunId = "123e4567-e89b-12d3-a456-426614174002";
const fileId = "123e4567-e89b-12d3-a456-426614174003";
const foreignId = "123e4567-e89b-12d3-a456-426614174004";
const origin = "http://localhost:3000";
const url = origin + "/api/repositories/" + repositoryId + "/explanations";
const body = { question: "What does greet do?", snapshotId, analysisRunId: null };
const content = "/* 🧭 */\r\nconst greet = 'cafe\u0301';\r\n";
const excerpt = "const greet = 'cafe\u0301';";

function request(raw: string | ReadableStream<Uint8Array>, headers: Record<string, string> = {}, signal?: AbortSignal) {
  const init = {
    method: "POST",
    body: raw,
    duplex: "half",
    signal,
    headers: { "Content-Type": "application/json", Origin: origin, ...headers },
  } as const;
  return new Request(url, init);
}

function jsonRequest(value: unknown = body, headers?: Record<string, string>, signal?: AbortSignal) {
  return request(JSON.stringify(value), headers, signal);
}

function successfulResult(run: string | null = null): Extract<RetrievalResult, { kind: "ok" }> {
  const startOffset = content.indexOf(excerpt);
  return {
    kind: "ok",
    scope: { repositoryId, snapshotId, commitSha: "a".repeat(40), analysisRunId: run },
    coverage: {
      indexedFiles: 8,
      storedTextFiles: 6,
      analysis: run ? { status: "partial", analyzedFiles: 3, eligibleFiles: 5 } : null,
      retrieval: { truncated: Boolean(run), searches: 2, filesRead: 1 },
    },
    evidence: [{
      repositoryId,
      snapshotId,
      analysisRunId: run,
      fileId,
      path: "src/greet.ts",
      kind: run ? "symbol" : "source",
      content,
      startOffset,
      endOffset: startOffset + excerpt.length,
    }],
  };
}

function fixture(result: RetrievalResult = successfulResult(), provider = createFakeProvider()) {
  const generate = vi.fn(provider.generate);
  const retrieve = vi.fn<(input: ExplanationRequest, signal: AbortSignal) => Promise<RetrievalResult>>()
    .mockResolvedValue(result);
  return {
    generate,
    retrieve,
    provider: { ...provider, generate },
    handle: createExplanationHandler({ retrieve, provider: { ...provider, generate } }),
  };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function expectSafeError(response: Response, status: number, code?: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    error: { code: code ?? expect.any(String), message: expect.any(String) },
  });
}

describe("explanation API boundary", () => {
  const unexpectedFetch = vi.fn(() => { throw new Error("Unexpected external request"); });

  beforeEach(() => {
    unexpectedFetch.mockClear();
    vi.stubGlobal("fetch", unexpectedFetch);
  });

  afterEach(() => {
    expect(unexpectedFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([
    ["invalid repository", jsonRequest, "invalid"],
    ["bad JSON", () => request("{"), repositoryId],
    ["array body", () => jsonRequest([body]), repositoryId],
    ["missing run field", () => jsonRequest({ snapshotId, question: body.question }), repositoryId],
    ["unknown field", () => jsonRequest({ ...body, evidence: [] }), repositoryId],
    ["invalid snapshot", () => jsonRequest({ ...body, snapshotId: "latest" }), repositoryId],
    ["invalid run", () => jsonRequest({ ...body, analysisRunId: 1 }), repositoryId],
    ["null focus", () => jsonRequest({ ...body, focusFileId: null }), repositoryId],
    ["blank question", () => jsonRequest({ ...body, question: "  " }), repositoryId],
    ["control character", () => jsonRequest({ ...body, question: "what\u0000now" }), repositoryId],
    ["too many scalars", () => jsonRequest({ ...body, question: "a".repeat(801) }), repositoryId],
    ["too many UTF-8 bytes", () => jsonRequest({ ...body, question: "🧭".repeat(513) }), repositoryId],
  ] as const)("rejects %s before retrieval or generation", async (_label, build, id) => {
    const { handle, generate, retrieve } = fixture();
    await expectSafeError(await handle(build(), id), 400, "invalid_request");
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([
    { Origin: "https://unrelated.example" },
    { Origin: "" },
    { Origin: "null" },
    { Origin: origin + "/path" },
    { Origin: origin + "?query" },
    { Origin: "http://user@localhost:3000" },
    { Origin: "https://bad.example", "X-Forwarded-Host": "bad.example" },
    { "Sec-Fetch-Site": "cross-site" },
  ] as Record<string, string>[])("rejects a cross-origin or invalid origin request with %j", async (headers) => {
    const { handle, generate, retrieve } = fixture();
    await expectSafeError(await handle(jsonRequest(body, headers), repositoryId), 403, "cross_origin");
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("requires Origin even on a same-site request", async () => {
    const { handle, retrieve } = fixture();
    const withoutOrigin = new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-site" },
      body: JSON.stringify(body),
    });
    await expectSafeError(await handle(withoutOrigin, repositoryId), 403);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("accepts the verified loopback Host after a Next.js URL rewrite", async () => {
    const { handle, retrieve } = fixture();
    const response = await handle(jsonRequest(body, {
      Host: "127.0.0.1:3000",
      Origin: "http://127.0.0.1:3000",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json; charset=utf-8",
    }), repositoryId);
    expect(response.status).toBe(200);
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  it("requires the JSON media type", async () => {
    const { handle, retrieve, generate } = fixture();
    await expectSafeError(await handle(jsonRequest(body, { "Content-Type": "text/plain" }), repositoryId),
      415, "unsupported_media_type");
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects excessive declared or streamed bytes and cancels the body", async () => {
    const { handle, retrieve, generate } = fixture();
    await expectSafeError(await handle(jsonRequest(body, { "Content-Length": "4097" }), repositoryId), 413);

    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4096).fill(32));
        controller.enqueue(new Uint8Array([32]));
      },
      cancel,
    });
    await expectSafeError(await handle(request(stream, { "Content-Length": "10" }), repositoryId), 413);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("accepts the exact byte cap and rejects invalid UTF-8", async () => {
    const { handle, retrieve } = fixture();
    const valid = JSON.stringify(body);
    const padded = valid + " ".repeat(4096 - Buffer.byteLength(valid));
    expect((await handle(request(padded), repositoryId)).status).toBe(200);

    const invalid = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0x22, 0xc3, 0x22]));
        controller.close();
      },
    });
    await expectSafeError(await handle(request(invalid), repositoryId), 400);
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  it("normalizes explicit IDs and returns a canonical pinned citation", async () => {
    const { handle, retrieve, generate } = fixture(successfulResult(analysisRunId));
    const response = await handle(jsonRequest({
      ...body,
      question: "   What does greet do?   ",
      snapshotId: snapshotId.toUpperCase(),
      analysisRunId: analysisRunId.toUpperCase(),
      focusFileId: fileId.toUpperCase(),
    }), repositoryId.toUpperCase());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(retrieve).toHaveBeenCalledExactlyOnceWith({
      ...body, repositoryId, snapshotId, analysisRunId, focusFileId: fileId,
    }, expect.any(AbortSignal));

    const data = await response.json();
    const startOffset = content.indexOf(excerpt);
    expect(data).toMatchObject({
      status: "answered",
      generation: "fixture",
      scope: { repositoryId, snapshotId, analysisRunId, commitSha: "a".repeat(40) },
      coverage: {
        indexedFiles: 8,
        storedTextFiles: 6,
        analysis: { status: "partial", analyzedFiles: 3, eligibleFiles: 5 },
        retrieval: { truncated: true },
      },
      citations: [{
        id: expect.any(String),
        kind: "symbol",
        fileId,
        path: "src/greet.ts",
        analysisRunId,
        excerpt,
        range: { startOffset, endOffset: startOffset + excerpt.length, startLine: 2, endLine: 2 },
      }],
    });
    expect(data.sections[0].evidenceIds).toEqual([data.citations[0].id]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("answers with snapshot evidence when no published run is selected", async () => {
    const { handle, generate } = fixture();
    const response = await handle(jsonRequest(), repositoryId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "answered",
      scope: { repositoryId, snapshotId, analysisRunId: null },
      coverage: { analysis: null },
      citations: [{ kind: "source", analysisRunId: null, fileId }],
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("rejects unexpected retrieved scope without passing contents to the provider", async () => {
    const result = successfulResult();
    for (const scope of [
      { ...result.scope, repositoryId: foreignId },
      { ...result.scope, snapshotId: foreignId },
      { ...result.scope, analysisRunId },
    ]) {
      const { handle, generate } = fixture({ ...result, scope });
      const response = await handle(jsonRequest(), repositoryId);
      expect([404, 503]).toContain(response.status);
      expect(await response.text()).not.toContain(foreignId);
      expect(generate).not.toHaveBeenCalled();
    }
  });

  it("maps inaccessible pins and retrieval failures to safe errors", async () => {
    const missing = fixture({ kind: "not_found" });
    await expectSafeError(await missing.handle(jsonRequest({ ...body, focusFileId: foreignId }), repositoryId), 404);
    expect(missing.generate).not.toHaveBeenCalled();

    const unavailable = fixture({ kind: "unavailable" });
    await expectSafeError(await unavailable.handle(jsonRequest(), repositoryId), 503);
    unavailable.retrieve.mockRejectedValueOnce(new Error("raw database error: test-only sensitive value"));
    const response = await unavailable.handle(jsonRequest(), repositoryId);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("test-only sensitive value");
    expect(unavailable.generate).not.toHaveBeenCalled();
  });

  it("returns insufficient evidence without generation when retrieval has no citable excerpts", async () => {
    const { handle, generate } = fixture({ ...successfulResult(), evidence: [] });
    const response = await handle(jsonRequest(), repositoryId);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data).toMatchObject({
      status: "insufficient_evidence",
      scope: { repositoryId, snapshotId, analysisRunId: null },
      coverage: { indexedFiles: 8, storedTextFiles: 6 },
      reason: expect.any(String),
    });
    expect(data).not.toHaveProperty("sections");
    expect(data).not.toHaveProperty("citations");
    expect(generate).not.toHaveBeenCalled();
  });

  it("honors a structured provider abstention", async () => {
    const { handle, generate } = fixture(successfulResult(), createFakeProvider("insufficient"));
    const response = await handle(jsonRequest(), repositoryId);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.status).toBe("insufficient_evidence");
    expect(data).not.toHaveProperty("sections");
    expect(data).not.toHaveProperty("citations");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("returns unavailable with no configured provider or retrieval side effects", async () => {
    const { retrieve } = fixture();
    const handle = createExplanationHandler({ retrieve });
    await expectSafeError(await handle(jsonRequest(), repositoryId), 503);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("refuses an injected fake provider in production before retrieval", async () => {
    const { handle, retrieve, generate } = fixture();
    vi.stubEnv("NODE_ENV", "production");
    await expectSafeError(await handle(jsonRequest(), repositoryId), 503);
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed JSON", "test-only private response"],
    ["oversized output", "x".repeat(65537)],
    ["unknown evidence ID", JSON.stringify({
      status: "answered",
      sections: [{ text: "test-only private response", evidenceIds: ["e_00000000000000000000000000000000"] }],
    })],
  ])("rejects %s from a single provider call and returns no provider payload", async (_case, raw) => {
    const provider: Provider = { kind: "fixture", generate: async () => raw };
    const { handle, generate } = fixture(successfulResult(), provider);
    const response = await handle(jsonRequest(), repositoryId);
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain(raw);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("returns sanitized upstream failures without automatically retrying", async () => {
    const provider: Provider = {
      kind: "fixture",
      generate: async () => { throw new Error("test-only private upstream details"); },
    };
    const { handle, generate } = fixture(successfulResult(), provider);
    const response = await handle(jsonRequest(), repositoryId);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("test-only private upstream details");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("bounds a slow body read and cancels its stream", async () => {
    vi.useFakeTimers();
    const { provider, retrieve } = fixture();
    const handle = createExplanationHandler({ provider, retrieve, deadlineMs: 50 });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const completion = handle(request(stream), repositoryId);
    await vi.advanceTimersByTimeAsync(51);
    await expectSafeError(await completion, 504);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(retrieve).not.toHaveBeenCalled();
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it("enforces two active requests, aborts retrieval, and retains admission until it settles", async () => {
    const first = pending<RetrievalResult>();
    const second = pending<RetrievalResult>();
    const firstEntered = pending<void>();
    const secondEntered = pending<void>();
    const firstController = new AbortController();
    const { provider, generate, retrieve } = fixture();
    retrieve.mockImplementationOnce(() => {
      firstEntered.resolve();
      return first.promise;
    }).mockImplementationOnce(() => {
      secondEntered.resolve();
      return second.promise;
    });
    const handle = createExplanationHandler({ retrieve, provider });
    const active = handle(jsonRequest(body, undefined, firstController.signal), repositoryId);
    await firstEntered.promise;
    const occupied = handle(jsonRequest(), repositoryId);
    try {
      await secondEntered.promise;
      await expectSafeError(await handle(jsonRequest(), repositoryId), 429);
      firstController.abort();
      await expectSafeError(await active, 504);
      expect(retrieve.mock.calls[0][1].aborted).toBe(true);
      await expectSafeError(await handle(jsonRequest(), repositoryId), 429);
      expect(generate).not.toHaveBeenCalled();
    } finally {
      first.resolve(successfulResult());
      second.resolve(successfulResult());
      await Promise.allSettled([active, occupied]);
    }
    expect(generate).toHaveBeenCalledTimes(1);
    expect((await handle(jsonRequest(), repositoryId)).status).toBe(200);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("times out a noncooperative provider, aborts its signal and discards late output", async () => {
    vi.useFakeTimers();
    const late = pending<string>();
    const provider: Provider = { kind: "fixture", generate: vi.fn(() => late.promise) };
    const { retrieve } = fixture();
    const handle = createExplanationHandler({ retrieve, provider, deadlineMs: 1000, providerDeadlineMs: 50 });
    const completion = handle(jsonRequest(), repositoryId);
    try {
      await vi.advanceTimersByTimeAsync(51);
      await expectSafeError(await completion, 504);
      expect(provider.generate).toHaveBeenCalledTimes(1);
      expect(provider.generate).toHaveBeenCalledWith(expect.objectContaining({
        signal: expect.objectContaining({ aborted: true }),
      }));
    } finally {
      late.resolve(JSON.stringify({ status: "insufficient_evidence" }));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(provider.generate).toHaveBeenCalledTimes(1);
  });

  it("does not start work for an already aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    const { handle, retrieve, generate } = fixture();
    await expectSafeError(await handle(jsonRequest(body, undefined, controller.signal), repositoryId), 504);
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
});
