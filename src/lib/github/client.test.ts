import { afterEach, describe, expect, it, vi } from "vitest";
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

function blobPayload(
  bytes: Uint8Array,
  overrides: Record<string, unknown> = {},
) {
  return {
    sha: "c".repeat(40),
    size: bytes.byteLength,
    encoding: "base64",
    content: Buffer.from(bytes).toString("base64"),
    ...overrides,
  };
}

describe("GitHub REST client", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("sends an optional server token only as a bearer header to the fixed API host", async () => {
    const testToken = "fixture-token-not-a-credential";
    vi.stubEnv("GITHUB_TOKEN", testToken);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(repositoryPayload()))
      .mockResolvedValueOnce(jsonResponse({ sha: commitSha, commit: { tree: { sha: treeSha } } }))
      .mockResolvedValueOnce(jsonResponse({ sha: treeSha, truncated: false, tree: [] }))
      .mockResolvedValueOnce(jsonResponse(blobPayload(Buffer.from("ok"))));
    const client = createGitHubClient({ fetch: fetchMock });

    await client.getRepository(repository);
    await client.resolveCommit(repository, "main", "main");
    await client.getRecursiveTree(repository, { sha: commitSha, treeSha });
    await client.getBlob(repository, "c".repeat(40), { maxBytes: 2 });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [url, init] of fetchMock.mock.calls) {
      const headers = init?.headers as Record<string, string>;
      expect(new URL(String(url)).origin).toBe("https://api.github.com");
      expect(headers.Authorization).toBe(`Bearer ${testToken}`);
      expect(Object.entries(headers).filter(([, value]) => value.includes(testToken)).map(([key]) => key)).toEqual(["Authorization"]);
    }
  });

  it("keeps public requests unauthenticated when GITHUB_TOKEN is missing", async () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(repositoryPayload()));
    const client = createGitHubClient({ fetch: fetchMock });

    await client.getRepository(repository);

    expect(fetchMock.mock.calls[0][1]?.headers).not.toHaveProperty("Authorization");
  });

  it("does not follow a redirect or leak the configured token to its location", async () => {
    const testToken = "redirect-fixture-token-not-real";
    vi.stubEnv("GITHUB_TOKEN", testToken);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, { status: 302, headers: { Location: "https://attacker.invalid/collect" } }),
    );
    const client = createGitHubClient({ fetch: fetchMock });

    await expect(client.getRepository(repository)).rejects.toMatchObject({ code: "redirect_rejected" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.github.com/repos/facebook/react");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual", cache: "no-store" });
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ Authorization: `Bearer ${testToken}` });
  });

  it("preserves sanitized rate-limit handling and never includes the token in errors", async () => {
    const testToken = "rate-limit-fixture-token-not-real";
    vi.stubEnv("GITHUB_TOKEN", testToken);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`upstream diagnostic ${testToken}`, {
        status: 429,
        headers: { "Retry-After": "7" },
      }),
    );
    const client = createGitHubClient({ fetch: fetchMock });

    let caught: unknown;
    try {
      await client.getRepository(repository);
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ code: "rate_limited", retryAfterSeconds: 7 });
    expect(String(caught)).not.toContain(testToken);
    expect(JSON.stringify(caught)).not.toContain(testToken);
  });

  it("sanitizes network errors that contain credential text", async () => {
    const testToken = "network-fixture-token-not-real";
    vi.stubEnv("GITHUB_TOKEN", testToken);
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error(`request failed ${testToken}`));
    const client = createGitHubClient({ fetch: fetchMock });

    const error = await client.getRepository(repository).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "network_error",
      message: "The GitHub request could not be completed.",
    });
    expect(String(error)).not.toContain(testToken);
    expect(JSON.stringify(error)).not.toContain(testToken);
  });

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
        body: {
          getReader: () => ({
            read: () =>
              new Promise((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              }),
            releaseLock: vi.fn(),
          }),
        },
      } as unknown as Response;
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

  describe("getBlob", () => {
    it("retrieves a blob by its SHA from the fixed API host and validates its decoded size", async () => {
      const bytes = new TextEncoder().encode("hello");
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(blobPayload(bytes)));
      const client = createGitHubClient({ fetch: fetchMock });

      await expect(
        client.getBlob(repository, "c".repeat(40), { maxBytes: 5, expectedSize: 5 }),
      ).resolves.toEqual(Buffer.from(bytes));
      expect(fetchMock.mock.calls[0][0]).toBe(
        "https://api.github.com/repos/facebook/react/git/blobs/cccccccccccccccccccccccccccccccccccccccc",
      );
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "GET", redirect: "manual" });
    });

    it("accepts GitHub's line-wrapped base64 and the exact maximum file boundary", async () => {
      const bytes = new TextEncoder().encode("abcd");
      const base64 = Buffer.from(bytes).toString("base64");
      const client = createGitHubClient({
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse(blobPayload(bytes, { content: `${base64.slice(0, 4)}\n${base64.slice(4)}` })),
        ),
      });

      await expect(
        client.getBlob(repository, "c".repeat(40), { maxBytes: 4, expectedSize: 4 }),
      ).resolves.toEqual(Buffer.from(bytes));
    });

    it.each(["YQ===", "Y Q==", "YQ==junk", "YQ=", "!!!!"])(
      "rejects malformed or non-canonical base64 %s",
      async (content) => {
        const client = createGitHubClient({
          fetch: vi.fn<typeof fetch>().mockResolvedValue(
            jsonResponse(blobPayload(new Uint8Array([0x61]), { content })),
          ),
        });
        await expect(
          client.getBlob(repository, "c".repeat(40), { maxBytes: 10, expectedSize: 1 }),
        ).rejects.toMatchObject({ code: "invalid_response" });
      },
    );

    it("rejects malformed blob shapes, wrong SHA, and size mismatches", async () => {
      const bytes = new Uint8Array([0x61]);
      for (const payload of [
        blobPayload(bytes, { encoding: "utf8" }),
        blobPayload(bytes, { sha: "d".repeat(40) }),
        blobPayload(bytes, { size: 2 }),
      ]) {
        const client = createGitHubClient({
          fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(payload)),
        });
        await expect(
          client.getBlob(repository, "c".repeat(40), { maxBytes: 10, expectedSize: 1 }),
        ).rejects.toMatchObject({ code: "invalid_response" });
      }
    });

    it("rejects a blob larger than the requested file limit", async () => {
      const bytes = new TextEncoder().encode("too large");
      const client = createGitHubClient({
        fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(blobPayload(bytes))),
      });

      await expect(
        client.getBlob(repository, "c".repeat(40), { maxBytes: 4 }),
      ).rejects.toMatchObject({ code: "blob_too_large" });
    });

    it("bounds both declared and streamed response bodies", async () => {
      const declaredSizeClient = createGitHubClient({
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          new Response("{}", {
            status: 200,
            headers: { "Content-Length": "5000" },
          }),
        ),
      });
      await expect(
        declaredSizeClient.getBlob(repository, "c".repeat(40), { maxBytes: 1 }),
      ).rejects.toMatchObject({ code: "response_too_large" });

      const oversizedJson = JSON.stringify(blobPayload(new Uint8Array(), { content: "A".repeat(5_000) }));
      const streamedSizeClient = createGitHubClient({
        fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(oversizedJson, { status: 200 })),
      });
      await expect(
        streamedSizeClient.getBlob(repository, "c".repeat(40), { maxBytes: 1 }),
      ).rejects.toMatchObject({ code: "response_too_large" });
    });

    it("rejects redirects and never follows their locations", async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 302, headers: { Location: "http://127.0.0.1" } }));
      const client = createGitHubClient({ fetch: fetchMock });

      await expect(
        client.getBlob(repository, "c".repeat(40), { maxBytes: 1 }),
      ).rejects.toMatchObject({ code: "redirect_rejected" });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
    });

    it("maps missing blobs and rate limits to sanitized errors", async () => {
      const missing = createGitHubClient({
        fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 })),
      });
      await expect(missing.getBlob(repository, "c".repeat(40), { maxBytes: 10 })).rejects.toMatchObject({
        code: "blob_not_found",
      });

      const limited = createGitHubClient({
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(null, { status: 429, headers: { "Retry-After": "7" } }),
        ),
      });
      await expect(limited.getBlob(repository, "c".repeat(40), { maxBytes: 10 })).rejects.toMatchObject({
        code: "rate_limited",
        retryAfterSeconds: 7,
      });
    });

    it("rejects invalid blob SHAs before making a request", async () => {
      const fetchMock = vi.fn<typeof fetch>();
      const client = createGitHubClient({ fetch: fetchMock });

      await expect(client.getBlob(repository, "../../etc/passwd", { maxBytes: 10 })).rejects.toMatchObject({
        code: "invalid_response",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("enforces the request timeout while reading a blob response body", async () => {
      const fetchMock = vi.fn<typeof fetch>((_input, init) => {
        const signal = init?.signal as AbortSignal;
        const response = {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: () =>
                new Promise((_resolve, reject) => {
                  signal.addEventListener(
                    "abort",
                    () => reject(new DOMException("Aborted", "AbortError")),
                    { once: true },
                  );
                }),
              releaseLock: vi.fn(),
            }),
          },
        } as unknown as Response;
        return Promise.resolve(response);
      });
      const client = createGitHubClient({ fetch: fetchMock, timeoutMs: 5 });

      await expect(
        client.getBlob(repository, "c".repeat(40), { maxBytes: 10 }),
      ).rejects.toMatchObject({ code: "timeout" });
    });

    it("honors a caller-provided abort signal for active GitHub requests", async () => {
      const controller = new AbortController();
      const fetchMock = vi.fn<typeof fetch>((_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        }),
      );
      const client = createGitHubClient({ fetch: fetchMock, signal: controller.signal });
      const pending = client.getBlob(repository, "c".repeat(40), { maxBytes: 10 });
      controller.abort();

      await expect(pending).rejects.toMatchObject({ code: "timeout" });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][1]?.signal).not.toBe(controller.signal);
    });
  });
});
