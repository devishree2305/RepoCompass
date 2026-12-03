import { describe, expect, it, vi } from "vitest";
import { createGitHubClient, GitHubApiError } from "./client";
import { parseRepositoryUrl } from "./repository-url";

const repository = parseRepositoryUrl("https://github.com/facebook/react");
const commitSha = "a".repeat(40);
const treeSha = "b".repeat(40);

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

function repositoryPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: 10270250,
    private: false,
    name: "react",
    full_name: "facebook/react",
    owner: { login: "facebook" },
    default_branch: "main",
    description: "A library",
    ...overrides,
  };
}

describe("GitHub REST client", () => {
  it("retrieves and validates public repository metadata from the fixed API host", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(repositoryPayload()));
    const client = createGitHubClient({ fetch: fetchMock });

    await expect(client.getRepository(repository)).resolves.toEqual({
      githubRepoId: 10270250,
      owner: "facebook",
      name: "react",
      canonicalFullName: "facebook/react",
      defaultBranch: "main",
      description: "A library",
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.github.com/repos/facebook/react");
    expect(init).toEqual(
      expect.objectContaining({
        method: "GET",
        redirect: "manual",
        headers: expect.objectContaining({
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        }),
      }),
    );
  });

  it("maps a metadata 404 to a safe repository-not-found error", async () => {
    const client = createGitHubClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 })),
    });

    await expect(client.getRepository(repository)).rejects.toMatchObject({
      name: "GitHubApiError",
      code: "repository_not_found",
    });
  });

  it("rejects a private repository without exposing the response body", async () => {
    const client = createGitHubClient({
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse(repositoryPayload({ private: true }))),
    });

    await expect(client.getRepository(repository)).rejects.toMatchObject({
      code: "repository_not_found",
      message: "The public GitHub repository was not found.",
    });
  });

  it("resolves an explicit ref to a commit and tree SHA", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ sha: commitSha, commit: { tree: { sha: treeSha } } }));
    const client = createGitHubClient({ fetch: fetchMock });

    await expect(client.resolveCommit(repository, "main", "release/v1")).resolves.toEqual({
      sha: commitSha,
      treeSha,
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://api.github.com/repos/facebook/react/commits/release%2Fv1",
    );
  });

  it("uses the default branch when no ref is provided", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ sha: commitSha, commit: { tree: { sha: treeSha } } }));
    const client = createGitHubClient({ fetch: fetchMock });

    await client.resolveCommit(repository, "main");
    expect(fetchMock.mock.calls[0][0]).toContain("/commits/main");
  });

  it("maps a missing commit ref to a safe ref-not-found error", async () => {
    const client = createGitHubClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 })),
    });

    await expect(client.resolveCommit(repository, "main", "missing")).rejects.toMatchObject({
      code: "ref_not_found",
    });
  });

  it("retrieves a complete recursive tree pinned to the commit tree SHA", async () => {
    const payload = {
      sha: treeSha,
      truncated: false,
      tree: [{ path: "src/index.ts", mode: "100644", type: "blob", sha: commitSha, size: 12 }],
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(payload));
    const client = createGitHubClient({ fetch: fetchMock });

    await expect(client.getRecursiveTree(repository, { sha: commitSha, treeSha })).resolves.toEqual({
      sha: treeSha,
      entries: payload.tree,
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.github.com/repos/facebook/react/git/trees/${treeSha}?recursive=1`,
    );
  });

  it("rejects truncated trees rather than returning an incomplete snapshot", async () => {
    const client = createGitHubClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({ sha: treeSha, truncated: true, tree: [] }),
      ),
    });

    await expect(client.getRecursiveTree(repository, { sha: commitSha, treeSha })).rejects.toMatchObject(
      { code: "truncated_tree" },
    );
  });

  it("classifies rate-limit responses and carries a safe retry delay", async () => {
    const client = createGitHubClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(null, {
          status: 403,
          headers: {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(Math.floor(Date.now() / 1_000) + 30),
          },
        }),
      ),
    });

    await expect(client.getRepository(repository)).rejects.toMatchObject({
      code: "rate_limited",
      retryAfterSeconds: expect.any(Number),
    });
  });

  it("rejects redirects and does not follow the returned location", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 302, headers: { Location: "http://127.0.0.1" } }));
    const client = createGitHubClient({ fetch: fetchMock });

    await expect(client.getRepository(repository)).rejects.toMatchObject({
      code: "redirect_rejected",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
  });

  it("classifies a request timeout", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal as AbortSignal;
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        }),
    );
    const client = createGitHubClient({ fetch: fetchMock, timeoutMs: 5 });

    await expect(client.getRepository(repository)).rejects.toMatchObject({ code: "timeout" });
  });

  it("keeps the timeout active while the response body is being read", async () => {
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      const signal = init?.signal as AbortSignal;
      const response = {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
              once: true,
            });
          }),
      } as Response;
      return Promise.resolve(response);
    });
    const client = createGitHubClient({ fetch: fetchMock, timeoutMs: 5 });

    await expect(client.getRepository(repository)).rejects.toMatchObject({ code: "timeout" });
  });

  it("does not expose network error details", async () => {
    const client = createGitHubClient({
      fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error("private socket diagnostic")),
    });

    try {
      await client.getRepository(repository);
      throw new Error("Expected request to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubApiError);
      expect(error).toMatchObject({ code: "network_error" });
      expect((error as Error).message).not.toContain("private socket diagnostic");
    }
  });

  it("rejects malformed JSON and malformed response shapes", async () => {
    const malformedJsonClient = createGitHubClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response("{", { status: 200 })),
    });
    await expect(malformedJsonClient.getRepository(repository)).rejects.toMatchObject({
      code: "invalid_response",
    });

    const malformedShapeClient = createGitHubClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ id: "not-an-id" })),
    });
    await expect(malformedShapeClient.getRepository(repository)).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("classifies GitHub 5xx failures", async () => {
    const client = createGitHubClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })),
    });

    await expect(client.getRepository(repository)).rejects.toMatchObject({
      code: "upstream_error",
      statusCode: 503,
    });
  });
});
