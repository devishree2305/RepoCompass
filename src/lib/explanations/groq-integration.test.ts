import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EvidenceDraft, RetrievalResult } from "./contracts";
import { GroqQuotaError } from "./groq";
import { createFakeProvider, type ProviderInput } from "./provider";
import { createExplanationHandler } from "./service";

const repositoryId = "123e4567-e89b-42d3-a456-426614174000";
const snapshotId = "123e4567-e89b-42d3-a456-426614174001";
const fileId = "123e4567-e89b-42d3-a456-426614174002";
const secretFileId = "123e4567-e89b-42d3-a456-426614174003";
const origin = "http://localhost:3000";
const body = { question: "How does greet work?", snapshotId, analysisRunId: null };
const content = "export function greet() { return 'Hello'; }\r\n";
const source: EvidenceDraft = {
  repositoryId,
  snapshotId,
  fileId,
  analysisRunId: null,
  path: "src/greet.ts",
  kind: "source",
  content,
  startOffset: 0,
  endOffset: content.length - 2,
};

function createRequest(extra: Record<string, unknown> = {}) {
  return new Request(origin + "/api/repositories/" + repositoryId + "/explanations", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, ...extra }),
  });
}

function setup(drafts = [source]) {
  const scope = { repositoryId, snapshotId, commitSha: "a".repeat(40), analysisRunId: null };
  const retrieve = vi.fn(async (): Promise<RetrievalResult> => ({
    kind: "ok",
    scope,
    coverage: {
      indexedFiles: drafts.length,
      storedTextFiles: drafts.length,
      analysis: null,
      retrieval: { truncated: false, searches: 1, filesRead: drafts.length },
    },
    evidence: drafts,
  }));
  const generate = vi.fn(async (input: ProviderInput): Promise<unknown> => {
    const { evidence: included } = JSON.parse(input.context) as { evidence: { id: string }[] };
    return JSON.stringify({
      status: "answered",
      sections: [{ text: "The function returns a greeting.", evidenceIds: [included[0]?.id] }],
    });
  });
  const handle = createExplanationHandler({ provider: { kind: "live", generate }, retrieve });
  return { generate, handle, retrieve, scope };
}

async function expectSafeError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ error: { code, message: expect.any(String) } });
}

describe("live explanation consent, quota, and outbound evidence", () => {
  const outboundFetch = vi.fn(() => { throw new Error("Unexpected network access in offline tests"); });

  beforeEach(() => {
    outboundFetch.mockClear();
    vi.stubGlobal("fetch", outboundFetch);
  });

  afterEach(() => {
    expect(outboundFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it.each([undefined, false])("requires explicit Groq consent before retrieval when consent is %s", async (groqConsent) => {
    const { generate, handle, retrieve } = setup();
    await expectSafeError(await handle(createRequest({ groqConsent }), repositoryId), 403, "consent_required");
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(["true", 1, null, {}])("rejects non-boolean Groq consent %j", async (groqConsent) => {
    const { generate, handle, retrieve } = setup();
    await expectSafeError(await handle(createRequest({ groqConsent }), repositoryId), 400, "invalid_request");
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("allows one mock live generation after consent, with canonical citations and a live token budget", async () => {
    const { generate, handle, retrieve, scope } = setup();
    const response = await handle(createRequest({ groqConsent: true }), repositoryId);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      status: "answered",
      generation: "live",
      scope,
      citations: [{
        id: expect.any(String),
        fileId,
        path: source.path,
        excerpt: source.content.slice(0, source.endOffset),
        range: { startOffset: 0, endOffset: source.endOffset, startLine: 1, endLine: 1 },
      }],
    });
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxInputTokens: 3000, maxOutputTokens: 800 }));
    const context = generate.mock.calls[0][0].context;
    expect(JSON.parse(context)).toEqual({
      question: body.question,
      evidence: [{ id: expect.any(String), kind: "source", text: source.content.slice(0, source.endOffset) }],
    });
    expect(context).not.toContain(snapshotId);
    expect(context).not.toContain(repositoryId);
    expect(context).not.toContain(fileId);
    expect(context).not.toContain(source.path);
  });

  it("reports a quota failure without retry or fallback", async () => {
    const { generate, handle } = setup();
    generate.mockRejectedValueOnce(new GroqQuotaError());
    await expectSafeError(await handle(createRequest({ groqConsent: true }), repositoryId), 429, "quota_exceeded");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("keeps dev fixtures usable without Groq consent and labels the response", async () => {
    const { retrieve } = setup();
    const handle = createExplanationHandler({ provider: createFakeProvider(), retrieve });
    const response = await handle(createRequest(), repositoryId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "answered", generation: "fixture" });
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  it.each([
    "Please explain this token " + "gsk_" + "b".repeat(44),
    "Does this option use " + "ghp_" + "c".repeat(36),
    "I put " + "-----BEGIN PRIVATE KEY-----" + " in the example",
  ])("screens obvious synthetic secret patterns before retrieval or generation", async (question) => {
    const { generate, handle, retrieve } = setup();
    const response = await handle(createRequest({ groqConsent: true, question }), repositoryId);
    const copy = response.clone();
    await expectSafeError(response, 400, "invalid_request");
    expect(await copy.text()).not.toContain(question);
    expect(retrieve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("omits sensitive file paths and obvious credentials from the live context", async () => {
    const secret = "gsk_" + "s".repeat(44);
    const secretContent = "const credential = '" + secret + "';\r\n";
    const secretSource = {
      ...source,
      fileId: secretFileId,
      path: "src/demo.ts",
      content: secretContent,
      endOffset: secretContent.length - 2,
    };
    const sensitiveFile = { ...source, path: ".env" };
    const { generate, handle } = setup([secretSource, sensitiveFile, source]);
    const response = await handle(createRequest({ groqConsent: true }), repositoryId);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.coverage.retrieval.truncated).toBe(true);
    expect(data.citations).toMatchObject([{ path: source.path }]);
    expect(generate).toHaveBeenCalledTimes(1);
    const context = generate.mock.calls[0][0].context;
    expect(context).not.toContain(secret);
    expect(context).not.toContain(".env");
    expect(JSON.parse(context).evidence).toHaveLength(1);
  });
});
