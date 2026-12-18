import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepositoryFileContentResult } from "../repositories/file-content-query";
import type { Search } from "../search/params";
import type { ExplanationRequest, RetrievalResult, Scope } from "./contracts";
import { createGroqProvider } from "./groq";
import { createFakeProvider, GROQ_MODEL_FORMAT_BYTES, type ProviderInput } from "./provider";
import { retrieveEvidence } from "./retrieval";
import { createExplanationHandler } from "./service";

vi.mock(import("../db/admission"), async original => ({
  ...await original(), reserveGroq: async () => "allowed" as const,
}));

const id = (n: number) => "123e4567-e89b-42d3-a456-" + String(n).padStart(12, "0");
const scope = { repositoryId: id(1), snapshotId: id(2), analysisRunId: id(3), commitSha: "a".repeat(40) } satisfies Scope;
const poolPath = "src/lib/db/pool.ts";
const poolId = id(4);
// Representative source shape, using a configuration variable name only.
const poolSource = [
  'import { Pool } from "pg";', '', 'type GlobalPool = typeof globalThis & { sharedPool?: Pool };',
  'const state = globalThis as GlobalPool;', '',
  'export function getPool(): Pool {',
  '  if (state.sharedPool) return state.sharedPool;', '',
  '  const connectionString = process.env.DATABASE_URL;',
  '  if (!connectionString?.trim()) {',
  '    throw new Error("DATABASE_URL is required to connect to PostgreSQL.");',
  '  }', '',
  '  const pool = new Pool({',
  '    connectionString,',
  '    max: 5,',
  '    connectionTimeoutMillis: 3_000,',
  '  });',
  '  state.sharedPool = pool;',
  '  return pool;',
  '}', '',
].join("\r\n");
const questions = [
  "How does this repository connect to PostgreSQL?",
  "Explain how the PostgreSQL connection pool is initialized in this file.",
];
const pool = { fileId: poolId, path: poolPath, text: poolSource, rank: 0 };
const worker = { fileId: id(5), path: "src/lib/analysis/worker.ts", text: "// PostgreSQL returns BIGINT as text.", rank: 0 };
const docs = Array.from({ length: 6 }, (_, index) => ({
  fileId: id(10 + index), path: "docs/notes-" + index + ".md",
  text: "PostgreSQL is the application database. To connect locally, see the setup notes.\n".repeat(14),
  rank: 1,
}));
const files = [...docs, worker, pool];
const origin = "http://localhost:3000";

function request(question: string, focusFileId?: string) {
  return new Request(origin + "/explanations", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ snapshotId: scope.snapshotId, analysisRunId: scope.analysisRunId,
      question, focusFileId, groqConsent: true }),
  });
}

type IndexedReference = { fileId: string; path: string; startOffset: number; endOffset: number };

function mockIndex(implementationFirst: boolean, catalog = files, indexedReferences: IndexedReference[] = []) {
  const readFile = vi.fn(async (_scope: Scope, fileId: string): Promise<RepositoryFileContentResult> => {
    const item = catalog.find(file => file.fileId === fileId);
    if (!item) return { kind: "not_found" };
    return { kind: "found", value: {
      repositoryId: scope.repositoryId,
      snapshot: { id: scope.snapshotId, commitSha: scope.commitSha, finishedAt: "2026-12-15T00:00:00Z", fileCount: catalog.length },
      file: { id: item.fileId, path: item.path, fileType: item.rank === 0 ? "source" : "documentation",
        language: null, extension: null, isEntryPoint: false, content: item.text, sizeBytes: Buffer.byteLength(item.text) },
    } };
  });
  const search = vi.fn(async (query: Search) => {
    const matches = query.mode === "source" ? catalog.filter(file => file.text.includes(query.q))
      .sort((a, b) => (implementationFirst ? a.rank - b.rank : 0) || (a.path < b.path ? -1 : 1)) : [];
    return Response.json({
      repositoryId: query.repositoryId, snapshotId: query.snapshotId, analysisRunId: query.analysisRunId,
      commitSha: scope.commitSha, mode: query.mode, filters: { directory: null, language: null },
      nextCursor: matches.length > query.limit ? "more" : null,
      items: matches.slice(0, query.limit).map(item => {
        const startOffset = item.text.indexOf(query.q);
        return { fileId: item.fileId, path: item.path,
          location: { startOffset, endOffset: startOffset + query.q.length } };
      }),
    });
  });
  const references = vi.fn(async (_scope: Scope, fileId: string) => ({
    ranges: indexedReferences.filter(reference => reference.fileId === fileId), truncated: false,
  }));
  const retrieve = (input: ExplanationRequest, signal: AbortSignal) => retrieveEvidence(input, signal, {
    scope: async () => ({ scope, coverage: { indexedFiles: 147, storedTextFiles: 147,
      analysis: { status: "partial", analyzedFiles: 129, eligibleFiles: 133 } } }),
    search, file: readFile, references,
  }, 768);
  return { readFile, retrieve, search, references };
}

function poolEvidence(context: string) {
  const { evidence } = JSON.parse(context) as { evidence: { id: string; text: string }[] };
  return evidence.find(item => item.text.includes("process.env.DATABASE_URL") &&
    item.text.includes("new Pool(") && item.text.includes("connectionTimeoutMillis"));
}

function answeringFixture() {
  return vi.fn(async (input: ProviderInput) => {
    const supported = poolEvidence(input.context);
    if (!supported) return createFakeProvider("insufficient").generate(input);
    return JSON.stringify({ status: "answered", sections: [{ text: "The module creates a configured pool.", evidenceIds: [supported.id] }] });
  });
}

beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected real network"); })));
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("M8.4 representative pool explanation", () => {
  it("reproduces the repository-wide abstention using the old path-first Source pages", async () => {
    const { retrieve, search, readFile } = mockIndex(false);
    const generate = answeringFixture();
    const report = vi.fn();
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve, recordDiagnostic: report });
    const response = await handle(request(questions[0]), scope.repositoryId);
    expect(await response.json()).toMatchObject({ status: "insufficient_evidence", reason: "evidence_too_narrow" });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(6);
    expect(readFile.mock.calls.map(([, fileId]) => fileId)).not.toContain(poolId);
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: "provider_abstained" }));
  });

  it.each([
    { question: questions[0], focus: undefined, implementationFirst: true },
    { question: questions[1], focus: poolId, implementationFirst: false },
  ])("sends sufficient source and validates a single citation for $question", async ({ question, focus, implementationFirst }) => {
    const { retrieve, search, readFile } = mockIndex(implementationFirst);
    const generate = answeringFixture();
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve });
    const response = await handle(request(question, focus), scope.repositoryId);
    const result = await response.json();
    expect(result).toMatchObject({ status: "answered", scope, citations: [{ fileId: poolId, path: poolPath }] });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(search.mock.calls.length).toBeLessThanOrEqual(6);
    expect(readFile.mock.calls.length).toBeLessThanOrEqual(4);
    if (focus) expect(readFile.mock.calls[0][1]).toBe(poolId);
    const citation = result.citations[0];
    expect(citation.excerpt).toBe(poolSource.slice(citation.range.startOffset, citation.range.endOffset));
  });

  it("fits one useful passage in the actual Groq wire envelope with mocked transport", async () => {
    const { retrieve } = mockIndex(false, [pool]);
    const transport = vi.fn<typeof fetch>(async (_url, options) => {
      const raw = String(options?.body);
      expect(Buffer.byteLength(raw) + GROQ_MODEL_FORMAT_BYTES).toBeLessThanOrEqual(3000);
      const wire = JSON.parse(raw);
      expect(wire.max_completion_tokens).toBe(800);
      const supported = poolEvidence(wire.messages[1].content);
      expect(supported).toBeDefined();
      return Response.json({ object: "chat.completion", model: "openai/gpt-oss-120b", choices: [{
        index: 0, finish_reason: "stop", message: { role: "assistant",
          content: JSON.stringify({ status: "answered", sections: [{ text: "Pool configuration.", evidenceIds: [supported!.id] }] }) },
      }] });
    });
    const handle = createExplanationHandler({
      provider: createGroqProvider("synthetic-transport-fixture", transport), retrieve,
    });
    const result = await (await handle(request(questions[1], poolId), scope.repositoryId)).json();
    expect(result).toMatchObject({ status: "answered", citations: [{ fileId: poolId }] });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("supports the suggested selected-file overview without a search hit", async () => {
    const { retrieve, search } = mockIndex(true, [pool]);
    const generate = answeringFixture();
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve });
    const result = await (await handle(request("What are the responsibilities of the selected file?", poolId),
      scope.repositoryId)).json();
    expect(result).toMatchObject({ status: "answered", citations: [{ fileId: poolId }] });
    expect(search).not.toHaveBeenCalled();
  });

  it("does not treat differently cased quoted identifiers as focused evidence", async () => {
    const { retrieve } = mockIndex(true, [pool]);
    const generate = answeringFixture();
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve });
    const result = await (await handle(request('Explain "GETPOOL"', poolId), scope.repositoryId)).json();
    expect(result).toMatchObject({ status: "insufficient_evidence", reason: "no_usable_evidence" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("abstains before generation for unrelated questions even with a focused file", async () => {
    const { retrieve } = mockIndex(true);
    const generate = answeringFixture();
    const report = vi.fn();
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve, recordDiagnostic: report });
    const result = await (await handle(request("Where does the comet navigation calibrate?", poolId), scope.repositoryId)).json();
    expect(result).toMatchObject({ status: "insufficient_evidence", reason: "no_usable_evidence" });
    expect(generate).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: "no_relevant_evidence" }));
  });
});

describe("M9.3 representative repository-understanding questions", () => {
  const startId = id(21);
  const startPath = "src/start.ts";
  const dependencyId = id(22);
  const importLine = 'import { openStore } from "./store";';
  const startSource = [importLine, ...Array.from({ length: 12 }, () => ""), "startService();"].join("\n");
  const entry = { fileId: startId, path: startPath, text: startSource, rank: 0 };
  const dependency = { fileId: dependencyId, path: "src/store.ts", text: "export function openStore() {}", rank: 0 };
  const reference = { fileId: startId, path: startPath, startOffset: 0, endOffset: importLine.length };

  function evidenceFrom(input: ProviderInput) {
    return (JSON.parse(input.context) as { evidence: { id: string; kind: string; text: string }[] }).evidence;
  }

  it("returns a pinned entry-point citation from source evidence in a representative startup question", async () => {
    const { retrieve } = mockIndex(true, [entry, dependency]);
    const generate = vi.fn(async (input: ProviderInput) => {
      const start = evidenceFrom(input).find(item => item.text.includes("startService();"));
      expect(start).toBeDefined();
      return JSON.stringify({ status: "answered", sections: [{
        text: "The indexed entry module calls startService.", evidenceIds: [start!.id],
      }] });
    });
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve });
    const response = await handle(request('Which entry point calls "startService"?'), scope.repositoryId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "answered", scope, citations: [{ fileId: startId, path: startPath, kind: "source" }],
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("cites the import range for a dependency question using references from the pinned run", async () => {
    const { retrieve, references } = mockIndex(true, [entry, dependency], [reference]);
    const generate = vi.fn(async (input: ProviderInput) => {
      const imported = evidenceFrom(input).find(item => item.kind === "dependency" && item.text.includes(importLine));
      expect(imported).toBeDefined();
      return JSON.stringify({ status: "answered", sections: [{
        text: "The entry module imports openStore from ./store.", evidenceIds: [imported!.id],
      }] });
    });
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve });
    const response = await handle(request('Which module does "startService" import?'), scope.repositoryId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "answered", scope, citations: [{ fileId: startId, path: startPath,
        analysisRunId: scope.analysisRunId, kind: "dependency", excerpt: expect.stringContaining(importLine) }],
    });
    expect(references).toHaveBeenCalledExactlyOnceWith(scope, startId, expect.any(Number), expect.any(AbortSignal));
  });

  it("preserves a mock abstention for an ambiguous question with two competing source passages", async () => {
    const anotherEntry = { fileId: id(23), path: "src/preview.ts", text: "preview.startService();", rank: 0 };
    const { retrieve } = mockIndex(true, [entry, anotherEntry]);
    const generate = vi.fn(async (input: ProviderInput) => {
      const evidence = evidenceFrom(input);
      expect(evidence.some(item => /(?:^|\n)startService\(\);/.test(item.text))).toBe(true);
      expect(evidence.some(item => item.text.includes("preview.startService();"))).toBe(true);
      return createFakeProvider("insufficient").generate(input);
    });
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve });
    const response = await handle(request('Which "startService" call is the real entry point?'), scope.repositoryId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "insufficient_evidence", reason: "evidence_too_narrow", scope });
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe("private explanation diagnostics", () => {
  it.each([
    ["evidence_screened", "-----BEGIN PRIVATE KEY-----\nsynthetic"],
    ["context_budget", '"'.repeat(1850)],
    ["provider_failed", "A safe and short source."],
  ])("reports %s without copying source, question or provider output", async (outcome, text) => {
    const retrieve = async (): Promise<RetrievalResult> => ({
      kind: "ok", scope, coverage: { indexedFiles: 1, storedTextFiles: 1, analysis: null,
        retrieval: { truncated: false, searches: 1, filesRead: 1 } },
      evidence: [{ ...scope, analysisRunId: null, fileId: poolId, path: poolPath,
        kind: "source", content: text, startOffset: 0, endOffset: text.length }],
    });
    const recordDiagnostic = vi.fn();
    const generate = vi.fn(async () => "malformed-private-payload");
    const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve, recordDiagnostic });
    const response = await handle(request("Explain the example"), scope.repositoryId);
    expect(response.status).toBe(outcome === "provider_failed" ? 502 : 200);
    expect(recordDiagnostic).toHaveBeenCalledExactlyOnceWith({
      outcome, screenedFiles: 0, screenedDrafts: outcome === "evidence_screened" ? 1 : 0,
      retrievedExcerpts: 1, usableExcerpts: outcome === "evidence_screened" ? 0 : 1,
      promptExcerpts: outcome === "provider_failed" ? 1 : 0,
    });
    expect(await response.text()).not.toContain("malformed-private-payload");
    expect(generate).toHaveBeenCalledTimes(outcome === "provider_failed" ? 1 : 0);
  });
});
