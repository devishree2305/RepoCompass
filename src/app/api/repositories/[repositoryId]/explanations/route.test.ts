import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RetrievalResult } from "../../../../../lib/explanations/contracts";

const retrieve = vi.hoisted(() => vi.fn());
vi.mock("../../../../../lib/explanations/retrieval", () => ({ retrieveEvidence: retrieve }));
import { POST } from "./route";

const repositoryId = "123e4567-e89b-12d3-a456-426614174000";
const snapshotId = "123e4567-e89b-12d3-a456-426614174001";
const fileId = "123e4567-e89b-12d3-a456-426614174002";
const token = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64url");

function createRequest(owner = false, production = false) {
  return new Request(`${production ? "http://internal:3000" : "http://localhost:3000"}/api/repositories/${repositoryId}/explanations`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Origin: production ? "https://demo.example.test" : "http://localhost:3000",
      ...(production ? { Host: "demo.example.test" } : {}),
      ...(owner ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ snapshotId, analysisRunId: null, question: "Where is the dashboard?" }),
  });
}

function post(request = createRequest()) {
  return POST(request, { params: Promise.resolve({ repositoryId }) });
}

describe("explanations POST route", () => {
  beforeEach(() => {
    retrieve.mockReset();
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network request"); }));
    vi.stubEnv("REPOCOMPASS_OWNER_TOKEN", "");
    vi.stubEnv("REPOCOMPASS_PUBLIC_ORIGIN", "");
    vi.stubEnv("REPOCOMPASS_ALLOW_LOCAL_MUTATIONS", "true");
  });

  afterEach(() => {
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(["test", "production"])("keeps generation disabled in %s even when the fake flag is set", async (env) => {
    vi.stubEnv("NODE_ENV", env);
    vi.stubEnv("REPOCOMPASS_EXPLANATIONS_FAKE", "1");
    if (env === "production") {
      vi.stubEnv("REPOCOMPASS_OWNER_TOKEN", token);
      vi.stubEnv("REPOCOMPASS_PUBLIC_ORIGIN", "https://demo.example.test");
    }
    const response = await post(createRequest(env === "production", env === "production"));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ error: { code: "provider_unavailable" } });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("denies unauthorized production requests before body reading or retrieval", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("REPOCOMPASS_OWNER_TOKEN", token);
    vi.stubEnv("REPOCOMPASS_PUBLIC_ORIGIN", "https://demo.example.test");
    const request = createRequest(false, true);
    const response = await post(request);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "owner_authorization_required" } });
    expect(request.bodyUsed).toBe(false);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("fails closed in production independently of local opt-in and provider settings", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const response = await post();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "mutation_access_unavailable" } });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("requires an explicit development opt-in and labels fixtures in the response", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("REPOCOMPASS_EXPLANATIONS_FAKE", "");
    expect((await post()).status).toBe(503);
    expect(retrieve).not.toHaveBeenCalled();

    vi.stubEnv("REPOCOMPASS_EXPLANATIONS_FAKE", "1");
    const content = "export const dashboard = true;\n";
    retrieve.mockResolvedValue({
      kind: "ok",
      scope: { repositoryId, snapshotId, commitSha: "a".repeat(40), analysisRunId: null },
      coverage: { indexedFiles: 1, storedTextFiles: 1, analysis: null,
        retrieval: { truncated: false, searches: 1, filesRead: 1 } },
      evidence: [{ repositoryId, snapshotId, fileId, path: "src/dashboard.ts", analysisRunId: null,
        kind: "source", content, startOffset: 0, endOffset: content.length }],
    } satisfies RetrievalResult);
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "answered",
      generation: "fixture",
      scope: { repositoryId, snapshotId },
      citations: [{ fileId, path: "src/dashboard.ts", excerpt: content }],
    });
  });
});
