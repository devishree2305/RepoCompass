import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { reserveSubmission } from "../db/admission";
import * as githubClient from "../github/client";
import {
  GitHubApiError,
  type GitHubCommit,
  type GitHubRepositoryMetadata,
} from "../github/client";
import { parseRepositoryUrl } from "../github/repository-url";
import type { ActiveIndexingJob } from "../indexing/queries";
import * as indexingQueries from "../indexing/queries";
import type { CreateRepositoryIndexingJobResult } from "../indexing/persistence";
import {
  createSubmissionRateLimiter,
  handleRepositorySubmission,
  MAX_SUBMISSION_BODY_BYTES,
  type RepositorySubmissionDependencies,
} from "./submission";

vi.mock("../db/admission", () => ({ reserveSubmission: vi.fn() }));
vi.mock("../github/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../github/client")>(),
  createGitHubClient: vi.fn(),
}));
vi.mock("../indexing/queries", () => ({ findActiveIndexingJobByGitHubId: vi.fn() }));

const repositoryUrl = "https://github.com/example/project";
const parsedRepository = parseRepositoryUrl(repositoryUrl);
const metadata: GitHubRepositoryMetadata = {
  githubRepoId: 12345,
  owner: "Example",
  name: "Project",
  canonicalFullName: "example/project",
  defaultBranch: "main",
  description: "A public project",
};
const commit: GitHubCommit = { sha: "a".repeat(40), treeSha: "b".repeat(40) };
const created: CreateRepositoryIndexingJobResult = {
  kind: "created",
  repository: {
    id: "e7c3f202-566b-4f6d-a360-e452ea408862",
    githubRepoId: "12345",
    owner: metadata.owner,
    name: metadata.name,
    canonicalFullName: metadata.canonicalFullName,
    defaultBranch: metadata.defaultBranch,
    description: metadata.description,
  },
  job: {
    id: "9be2fc31-3bf1-4333-9b8f-1b343b9c21e3",
    repositoryId: "e7c3f202-566b-4f6d-a360-e452ea408862",
    status: "queued",
    requestedRef: null,
    commitSha: commit.sha,
    filesTotal: null,
    filesProcessed: 0,
  },
};
const activeJob: ActiveIndexingJob = {
  id: "d9161f9a-0642-4e46-92ab-307c0d0e052d",
  repositoryId: created.repository.id,
  status: "running",
};

function fixture(overrides: Partial<RepositorySubmissionDependencies> = {}) {
  const dependencies: RepositorySubmissionDependencies = {
    consumeRateLimit: vi.fn(() => ({ allowed: true, retryAfterSeconds: 0 })),
    reserveSubmissionBudget: vi.fn(async () => "allowed" as const),
    getRepository: vi.fn(async () => metadata),
    findActiveJob: vi.fn(async () => null),
    resolveCommit: vi.fn(async () => commit),
    createJob: vi.fn(async () => created),
    ...overrides,
  };
  return dependencies;
}

function request(
  body: unknown,
  headers: Record<string, string> = {},
  url = "http://localhost:3000/api/repositories",
): Request {
  const bodyText = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: new URL(url).origin,
      ...headers,
    },
    body: bodyText,
  });
}

async function payload(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

describe("POST /api/repositories", () => {
  it("creates a queued job and returns 202, Location, and safe initial progress", async () => {
    const dependencies = fixture();
    const incoming = request({ repositoryUrl });
    const response = await handleRepositorySubmission(incoming, dependencies);
    const data = await payload(response);

    expect(response.status).toBe(202);
    expect(response.headers.get("Location")).toBe("/api/indexing-jobs/" + created.job.id);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(data).toEqual({
      repository: {
        id: created.repository.id,
        owner: "Example",
        name: "Project",
        canonicalFullName: "example/project",
        defaultBranch: "main",
      },
      indexingJob: {
        id: created.job.id,
        status: "queued",
        requestedRef: null,
        commitSha: commit.sha,
        filesTotal: null,
        filesProcessed: 0,
        statusUrl: "/api/indexing-jobs/" + created.job.id,
      },
    });
    expect(dependencies.resolveCommit).toHaveBeenCalledWith(parsedRepository, "main", null, incoming.signal);
    expect(dependencies.createJob).toHaveBeenCalledWith({
      repository: metadata,
      requestedRef: null,
      commitSha: commit.sha,
    });
    expect(dependencies.getRepository).toHaveBeenCalledOnce();
    expect(dependencies.getRepository).toHaveBeenCalledWith(parsedRepository, incoming.signal);
    expect(dependencies.reserveSubmissionBudget).toHaveBeenCalledWith(incoming.signal);
    expect(vi.mocked(dependencies.reserveSubmissionBudget).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(dependencies.getRepository).mock.invocationCallOrder[0]);
    expect(dependencies.findActiveJob).toHaveBeenCalledWith(metadata.githubRepoId);
  });

  it("keeps an explicitly requested ref separate from the repository URL", async () => {
    const dependencies = fixture();
    const incoming = request({ repositoryUrl: repositoryUrl + ".git", ref: "release/v2" });
    await handleRepositorySubmission(incoming, dependencies);
    expect(dependencies.resolveCommit).toHaveBeenCalledWith(parsedRepository, "main", "release/v2", incoming.signal);
    expect(dependencies.createJob).toHaveBeenCalledWith(expect.objectContaining({
      requestedRef: "release/v2",
      commitSha: commit.sha,
    }));
  });

  it.each([
    ["malformed JSON", "{not json}", {}, 400],
    ["non-object JSON", "[]", {}, 400],
    ["missing repository URL", { ref: "main" }, {}, 400],
    ["unexpected field", { repositoryUrl, token: "do-not-accept" }, {}, 400],
    ["non-string ref", { repositoryUrl, ref: 3 }, {}, 400],
    ["invalid repository URL", { repositoryUrl: "http://github.com/example/project" }, {}, 400],
    ["invalid Git ref", { repositoryUrl, ref: "../main" }, {}, 400],
  ])("rejects %s before GitHub or database work", async (_label, body, headers, status) => {
    const dependencies = fixture();
    const response = await handleRepositorySubmission(request(body, headers), dependencies);
    expect(response.status).toBe(status);
    expect(dependencies.reserveSubmissionBudget).not.toHaveBeenCalled();
    expect(dependencies.getRepository).not.toHaveBeenCalled();
    expect(dependencies.findActiveJob).not.toHaveBeenCalled();
    expect(dependencies.createJob).not.toHaveBeenCalled();
  });

  it("requires JSON content type", async () => {
    const dependencies = fixture();
    const response = await handleRepositorySubmission(
      request({ repositoryUrl }, { "Content-Type": "text/plain" }),
      dependencies,
    );
    expect(response.status).toBe(415);
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it("rejects a declared body length over 4 KiB", async () => {
    const dependencies = fixture();
    const response = await handleRepositorySubmission(
      request({ repositoryUrl }, { "Content-Length": String(MAX_SUBMISSION_BODY_BYTES + 1) }),
      dependencies,
    );
    expect(response.status).toBe(413);
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it("accepts a valid request body exactly at the 4 KiB boundary", async () => {
    const dependencies = fixture();
    const compact = JSON.stringify({ repositoryUrl });
    const bodyAtLimit = compact + " ".repeat(MAX_SUBMISSION_BODY_BYTES - Buffer.byteLength(compact));
    const response = await handleRepositorySubmission(request(bodyAtLimit), dependencies);
    expect(response.status).toBe(202);
  });

  it("enforces the 4 KiB limit on streamed bytes when Content-Length is absent", async () => {
    const dependencies = fixture();
    const oversized = new Uint8Array(MAX_SUBMISSION_BODY_BYTES + 1);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversized);
        controller.close();
      },
    });
    const requestWithStream = new Request("http://localhost:3000/api/repositories", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: stream,
      duplex: "half",
    } as RequestInit);

    const response = await handleRepositorySubmission(requestWithStream, dependencies);
    expect(response.status).toBe(413);
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it("rejects invalid UTF-8 in the streamed JSON body", async () => {
    const dependencies = fixture();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xc3, 0x28]));
        controller.close();
      },
    });
    const requestWithStream = new Request("http://localhost:3000/api/repositories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const response = await handleRepositorySubmission(requestWithStream, dependencies);
    expect(response.status).toBe(400);
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it.each([
    ["mismatched Origin", { Origin: "https://attacker.example" }],
    ["malformed Origin path", { Origin: "http://localhost:3000/attacker" }],
    ["cross-site Fetch Metadata", { "Sec-Fetch-Site": "cross-site" }],
  ])("rejects %s", async (_label, headers) => {
    const dependencies = fixture();
    const response = await handleRepositorySubmission(request({ repositoryUrl }, headers), dependencies);
    expect(response.status).toBe(403);
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it("accepts a same-origin loopback request after Next.js normalizes its URL host", async () => {
    const dependencies = fixture();
    const request = new NextRequest("http://127.0.0.1:3001/api/repositories", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "127.0.0.1:3001",
        Origin: "http://127.0.0.1:3001",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ repositoryUrl }),
    });

    expect(request.url).toBe("http://localhost:3001/api/repositories");
    expect(request.headers.get("host")).toBe("127.0.0.1:3001");
    const response = await handleRepositorySubmission(request, dependencies);
    expect(response.status).toBe(202);
    expect(dependencies.getRepository).toHaveBeenCalledOnce();
  });

  it("rejects a different Origin that matches only Next.js's normalized URL", async () => {
    const dependencies = fixture();
    const request = new NextRequest("http://127.0.0.1:3001/api/repositories", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "127.0.0.1:3001",
        Origin: "http://localhost:3001",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ repositoryUrl }),
    });

    expect(request.url).toBe("http://localhost:3001/api/repositories");
    const response = await handleRepositorySubmission(request, dependencies);
    expect(response.status).toBe(403);
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it("returns 409 for an existing active job without resolving a commit", async () => {
    const dependencies = fixture({ findActiveJob: vi.fn(async () => activeJob) });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    const data = await payload(response);
    expect(response.status).toBe(409);
    expect(data).toMatchObject({
      error: { code: "indexing_in_progress" },
    });
    expect((data.error as Record<string, unknown>).activeJob).toEqual({
      id: activeJob.id,
      repositoryId: activeJob.repositoryId,
      status: activeJob.status,
      statusUrl: "/api/indexing-jobs/" + activeJob.id,
    });
    expect(dependencies.resolveCommit).not.toHaveBeenCalled();
    expect(dependencies.createJob).not.toHaveBeenCalled();
  });

  it("handles a concurrent active-job conflict through the database uniqueness result", async () => {
    const findActiveJob = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(activeJob);
    const dependencies = fixture({
      findActiveJob,
      createJob: vi.fn(async () => ({ kind: "already_active" as const })),
    });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    expect(response.status).toBe(409);
    expect(findActiveJob).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["repository missing", "repository_not_found", 404],
    ["ref missing", "ref_not_found", 422],
    ["empty repository", "empty_repository", 422],
  ])("maps GitHub %s to a safe status", async (_label, code, status) => {
    const dependencies = fixture({
      getRepository: vi.fn(async () => { throw new GitHubApiError(code as ConstructorParameters<typeof GitHubApiError>[0]); }),
    });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    expect(response.status).toBe(status);
    expect(JSON.stringify(await payload(response))).not.toContain("api.github.com");
    expect(dependencies.findActiveJob).not.toHaveBeenCalled();
  });

  it("maps GitHub rate limits to 503 and clamps Retry-After", async () => {
    const dependencies = fixture({
      getRepository: vi.fn(async () => {
        throw new GitHubApiError("rate_limited", { retryAfterSeconds: 9_999_999 });
      }),
    });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("3600");
    expect(JSON.stringify(await payload(response))).not.toContain("9999999");
  });

  it("maps GitHub timeouts to 504 without leaking internal errors", async () => {
    const dependencies = fixture({
      resolveCommit: vi.fn(async () => { throw new GitHubApiError("timeout"); }),
    });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    expect(response.status).toBe(504);
    expect(dependencies.createJob).not.toHaveBeenCalled();
  });

  it("returns generic service errors for database failures", async () => {
    const dependencies = fixture({
      findActiveJob: vi.fn(async () => { throw new Error("postgres://private-user:private-password/db"); }),
    });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    const json = JSON.stringify(await payload(response));
    expect(response.status).toBe(503);
    expect(json).not.toContain("private-user");
    expect(json).not.toContain("private-password");
  });

  it("sanitizes persistence throws and typed database failures", async () => {
    const throws = fixture({
      createJob: vi.fn(async () => { throw new Error("private database connection string"); }),
    });
    const thrownResponse = await handleRepositorySubmission(request({ repositoryUrl }), throws);
    expect(thrownResponse.status).toBe(503);
    expect(JSON.stringify(await payload(thrownResponse))).not.toContain("private database");

    const typedFailure = fixture({
      createJob: vi.fn(async () => ({ kind: "database_failure" as const })),
    });
    const failureResponse = await handleRepositorySubmission(request({ repositoryUrl }), typedFailure);
    expect(failureResponse.status).toBe(503);
  });

  it("does not expose GitHub IDs, descriptions, or raw persistence errors in the success response", async () => {
    const sensitiveMetadata = { ...metadata, description: "description-private-marker" };
    const dependencies = fixture({
      getRepository: vi.fn(async () => sensitiveMetadata),
      createJob: vi.fn(async () => ({
        ...created,
        repository: { ...created.repository, githubRepoId: "secret-id-marker", description: "description-private-marker" },
      })),
    });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    const json = JSON.stringify(await payload(response));
    expect(response.status).toBe(202);
    expect(json).not.toContain("secret-id-marker");
    expect(json).not.toContain("description-private-marker");
  });

  it("rate limits submissions process-wide without consulting forwarded IP headers", async () => {
    let now = 0;
    const consume = createSubmissionRateLimiter({ capacity: 1, refillIntervalMs: 6_000, now: () => now });
    expect(consume()).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(consume()).toEqual({ allowed: false, retryAfterSeconds: 6 });
    now = 6_000;
    expect(consume()).toEqual({ allowed: true, retryAfterSeconds: 0 });

    const dependencies = fixture({
      consumeRateLimit: vi.fn(() => ({ allowed: false, retryAfterSeconds: 10 })),
    });
    const response = await handleRepositorySubmission(
      request({ repositoryUrl }, { "X-Forwarded-For": "127.0.0.1" }),
      dependencies,
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("10");
    expect(dependencies.reserveSubmissionBudget).not.toHaveBeenCalled();
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it.each([
    ["limited", 429, "rate_limited"],
    ["unavailable", 503, "service_unavailable"],
  ] as const)("stops before GitHub when durable admission is %s", async (decision, status, code) => {
    const dependencies = fixture({ reserveSubmissionBudget: vi.fn(async () => decision) });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    expect(response.status).toBe(status);
    expect(await payload(response)).toMatchObject({ error: { code } });
    expect(dependencies.getRepository).not.toHaveBeenCalled();
    expect(dependencies.findActiveJob).not.toHaveBeenCalled();
    expect(dependencies.createJob).not.toHaveBeenCalled();
  });

  it("uses durable admission by default in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.mocked(reserveSubmission).mockResolvedValueOnce("limited");
    try {
      const response = await handleRepositorySubmission(request({ repositoryUrl }));
      expect(response.status).toBe(429);
      expect(reserveSubmission).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      vi.mocked(reserveSubmission).mockClear();
    }
  });

  it("forwards the incoming cancellation signal to the reserved budget and both default GitHub clients", async () => {
    const controller = new AbortController();
    const incoming = new Request(request({ repositoryUrl }), { signal: controller.signal });
    vi.stubEnv("NODE_ENV", "production");
    vi.mocked(reserveSubmission).mockResolvedValueOnce("allowed");
    const getRepository = vi.fn(async () => metadata);
    const resolveCommit = vi.fn(async () => {
      controller.abort();
      return commit;
    });
    const createClient = vi.mocked(githubClient.createGitHubClient).mockReturnValue({
      getRepository, resolveCommit,
    } as unknown as ReturnType<typeof githubClient.createGitHubClient>);
    const findActive = vi.mocked(indexingQueries.findActiveIndexingJobByGitHubId).mockResolvedValue(null);
    try {
      const response = await handleRepositorySubmission(incoming);
      expect(response.status).toBe(503);
      expect(reserveSubmission).toHaveBeenCalledWith(incoming.signal);
      expect(createClient.mock.calls).toEqual([[{ signal: incoming.signal }], [{ signal: incoming.signal }]]);
      expect(findActive).toHaveBeenCalledExactlyOnceWith(metadata.githubRepoId);
      expect(incoming.signal.aborted).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.mocked(reserveSubmission).mockClear();
      createClient.mockReset();
      findActive.mockReset();
    }
  });

  it("skips the local and durable budget on an already-aborted request", async () => {
    const controller = new AbortController();
    const incoming = new Request(request({ repositoryUrl }), { signal: controller.signal });
    controller.abort();
    const dependencies = fixture();
    const response = await handleRepositorySubmission(incoming, dependencies);
    expect(response.status).toBe(503);
    expect(dependencies.consumeRateLimit).not.toHaveBeenCalled();
    expect(dependencies.reserveSubmissionBudget).not.toHaveBeenCalled();
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it.each(["budget", "metadata", "active-job", "commit"] as const)(
    "stops after cancellation during %s before starting the next stage",
    async (stage) => {
      const controller = new AbortController();
      const incoming = new Request(request({ repositoryUrl }), { signal: controller.signal });
      const dependencies = fixture({
        reserveSubmissionBudget: vi.fn(async () => {
          if (stage === "budget") controller.abort();
          return "allowed" as const;
        }),
        getRepository: vi.fn(async () => {
          if (stage === "metadata") controller.abort();
          return metadata;
        }),
        findActiveJob: vi.fn(async () => {
          if (stage === "active-job") controller.abort();
          return null;
        }),
        resolveCommit: vi.fn(async () => {
          if (stage === "commit") controller.abort();
          return commit;
        }),
      });
      const response = await handleRepositorySubmission(incoming, dependencies);
      expect(response.status).toBe(503);
      expect(dependencies.createJob).not.toHaveBeenCalled();
      if (stage === "budget") expect(dependencies.getRepository).not.toHaveBeenCalled();
      if (stage === "budget" || stage === "metadata") expect(dependencies.findActiveJob).not.toHaveBeenCalled();
      if (stage !== "commit") expect(dependencies.resolveCommit).not.toHaveBeenCalled();
    },
  );

  it("sanitizes durable admission failures before any upstream work", async () => {
    const dependencies = fixture({ reserveSubmissionBudget: vi.fn(async () => { throw new Error("private diagnostic"); }) });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    expect(response.status).toBe(503);
    expect(JSON.stringify(await payload(response))).not.toContain("private diagnostic");
    expect(dependencies.getRepository).not.toHaveBeenCalled();
  });

  it.each([
    ["already_indexed", 409, "already_indexed"],
    ["capacity_reached", 429, "indexing_capacity_reached"],
    ["storage_full", 409, "indexing_storage_full"],
  ] as const)("maps %s without returning raw database state", async (kind, status, code) => {
    const dependencies = fixture({ createJob: vi.fn(async () => ({ kind })) });
    const response = await handleRepositorySubmission(request({ repositoryUrl }), dependencies);
    expect(response.status).toBe(status);
    expect(await payload(response)).toMatchObject({ error: { code } });
  });
});
