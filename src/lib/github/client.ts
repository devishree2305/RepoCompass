import {
  parseRepositoryRef,
  type ParsedRepositoryUrl,
} from "./repository-url";

const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
const MAX_API_RESPONSE_BYTES = 16 * 1024 * 1024;
const BASE64_JSON_OVERHEAD_BYTES = 4 * 1024;
const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export type GitHubApiErrorCode =
  | "repository_not_found"
  | "ref_not_found"
  | "empty_repository"
  | "forbidden"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "redirect_rejected"
  | "upstream_error"
  | "invalid_response"
  | "truncated_tree"
  | "blob_not_found"
  | "blob_too_large"
  | "response_too_large";

const SAFE_ERROR_MESSAGES: Record<GitHubApiErrorCode, string> = {
  repository_not_found: "The public GitHub repository was not found.",
  ref_not_found: "The requested GitHub ref was not found.",
  empty_repository: "The GitHub repository has no commit to index.",
  forbidden: "GitHub denied the repository request.",
  rate_limited: "GitHub rate limited the repository request.",
  timeout: "The GitHub request timed out.",
  network_error: "The GitHub request could not be completed.",
  redirect_rejected: "GitHub redirected the request; redirects are not followed.",
  upstream_error: "GitHub returned an unsuccessful response.",
  invalid_response: "GitHub returned an invalid response.",
  truncated_tree: "The GitHub repository tree is too large to retrieve completely.",
  blob_not_found: "The GitHub repository file blob was not found.",
  blob_too_large: "The GitHub repository file exceeds the allowed size.",
  response_too_large: "GitHub returned a response larger than the allowed limit.",
};

export class GitHubApiError extends Error {
  readonly code: GitHubApiErrorCode;
  readonly statusCode?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    code: GitHubApiErrorCode,
    options: { statusCode?: number; retryAfterSeconds?: number } = {},
  ) {
    super(SAFE_ERROR_MESSAGES[code]);
    this.name = "GitHubApiError";
    this.code = code;
    this.statusCode = options.statusCode;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export interface GitHubRepositoryMetadata {
  githubRepoId: number;
  owner: string;
  name: string;
  canonicalFullName: string;
  defaultBranch: string | null;
  description: string | null;
}

export interface GitHubCommit {
  sha: string;
  treeSha: string;
}

export interface GitHubTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
}

export interface GitHubTree {
  sha: string;
  entries: GitHubTreeEntry[];
}

export interface GitHubClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface GitHubRepositoryResponse {
  id: number;
  private: boolean;
  name: string;
  full_name: string;
  owner: { login: string };
  default_branch: string | null;
  description: string | null;
}

interface GitHubCommitResponse {
  sha: string;
  commit: { tree: { sha: string } };
}

interface GitHubTreeResponse {
  sha: string;
  truncated: boolean;
  tree: GitHubTreeEntry[];
}

interface GitHubBlobResponse {
  sha: string;
  size: number;
  encoding: "base64";
  content: string;
}

/** Create a public, read-only client. Fetch injection keeps it deterministic in tests. */
export function createGitHubClient(options: GitHubClientOptions = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // This module is used only from server-side repository submission and worker code.
  // A non-public environment variable is never serialized into client bundles.
  const token = process.env.GITHUB_TOKEN?.trim();

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("GitHub request timeout must be a positive integer.");
  }

  async function requestJson<T>(
    url: string,
    notFoundCode: "repository_not_found" | "ref_not_found" | "blob_not_found",
    maxResponseBytes = MAX_API_RESPONSE_BYTES,
  ): Promise<T> {
    if (new URL(url).origin !== GITHUB_API_ORIGIN) {
      throw new GitHubApiError("invalid_response");
    }
    assertResponseLimit(maxResponseBytes);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const requestSignal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;

    try {
      let response: Response;
      try {
        const headers: Record<string, string> = {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
          "User-Agent": "RepoCompass",
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        response = await fetchImpl(url, {
          method: "GET",
          headers,
          redirect: "manual",
          cache: "no-store",
          signal: requestSignal,
        });
      } catch (error) {
        if (requestSignal.aborted || isTimeoutError(error)) {
          throw new GitHubApiError("timeout");
        }
        throw new GitHubApiError("network_error");
      }

      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBody(response);
        throw new GitHubApiError("redirect_rejected", { statusCode: response.status });
      }

      if (response.status === 404) {
        await cancelResponseBody(response);
        throw new GitHubApiError(notFoundCode, { statusCode: response.status });
      }

      if (response.status === 403 || response.status === 429) {
        const retryAfterSeconds = getRetryAfterSeconds(response.headers);
        if (response.status === 429 || retryAfterSeconds !== undefined) {
          await cancelResponseBody(response);
          throw new GitHubApiError("rate_limited", {
            statusCode: response.status,
            retryAfterSeconds: retryAfterSeconds ?? 60,
          });
        }
        await cancelResponseBody(response);
        throw new GitHubApiError("forbidden", { statusCode: response.status });
      }

      if (!response.ok) {
        await cancelResponseBody(response);
        throw new GitHubApiError("upstream_error", { statusCode: response.status });
      }

      let body: Buffer;
      try {
        body = await readBodyBounded(response, maxResponseBytes);
      } catch (error) {
        if (error instanceof GitHubApiError) throw error;
        if (requestSignal.aborted || isTimeoutError(error)) {
          throw new GitHubApiError("timeout");
        }
        throw new GitHubApiError("network_error");
      }

      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
        return JSON.parse(text) as T;
      } catch (error) {
        if (requestSignal.aborted || isTimeoutError(error)) {
          throw new GitHubApiError("timeout");
        }
        throw new GitHubApiError("invalid_response", { statusCode: response.status });
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async getRepository(
      repository: ParsedRepositoryUrl,
    ): Promise<GitHubRepositoryMetadata> {
      const payload = await requestJson<unknown>(
        repositoryEndpoint(repository),
        "repository_not_found",
      );
      if (!isRepositoryResponse(payload)) {
        throw new GitHubApiError("invalid_response");
      }
      if (payload.private) {
        throw new GitHubApiError("repository_not_found", { statusCode: 404 });
      }

      return {
        githubRepoId: payload.id,
        owner: payload.owner.login,
        name: payload.name,
        canonicalFullName: payload.full_name.toLowerCase(),
        defaultBranch: payload.default_branch,
        description: payload.description,
      };
    },

    async resolveCommit(
      repository: ParsedRepositoryUrl,
      defaultBranch: string | null,
      requestedRef?: unknown,
    ): Promise<GitHubCommit> {
      const parsedRef = parseRepositoryRef(requestedRef);
      const ref = parsedRef ?? defaultBranch;
      if (!ref) {
        throw new GitHubApiError("empty_repository");
      }

      const url = `${repositoryEndpoint(repository)}/commits/${encodeURIComponent(ref)}`;
      const payload = await requestJson<unknown>(url, "ref_not_found");
      if (!isCommitResponse(payload)) {
        throw new GitHubApiError("invalid_response");
      }
      return { sha: payload.sha, treeSha: payload.commit.tree.sha };
    },

    async getRecursiveTree(
      repository: ParsedRepositoryUrl,
      commit: GitHubCommit,
    ): Promise<GitHubTree> {
      if (!isSha(commit.sha) || !isSha(commit.treeSha)) {
        throw new GitHubApiError("invalid_response");
      }

      const url = `${repositoryEndpoint(repository)}/git/trees/${encodeURIComponent(commit.treeSha)}?recursive=1`;
      const payload = await requestJson<unknown>(url, "repository_not_found");
      if (!isTreeResponse(payload)) {
        throw new GitHubApiError("invalid_response");
      }
      if (payload.truncated) {
        throw new GitHubApiError("truncated_tree");
      }

      return { sha: payload.sha, entries: payload.tree };
    },

    /** Retrieve one Git blob without allowing the API response to grow unbounded. */
    async getBlob(
      repository: ParsedRepositoryUrl,
      blobSha: string,
      options: { maxBytes: number; expectedSize?: number },
    ): Promise<Buffer> {
      if (!isSha(blobSha) || !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
        throw new GitHubApiError("invalid_response");
      }
      if (
        options.expectedSize !== undefined &&
        (!Number.isSafeInteger(options.expectedSize) || options.expectedSize < 0)
      ) {
        throw new GitHubApiError("invalid_response");
      }
      if (options.expectedSize !== undefined && options.expectedSize > options.maxBytes) {
        throw new GitHubApiError("blob_too_large");
      }

      const maxResponseBytes = Math.ceil(options.maxBytes / 3) * 4 + BASE64_JSON_OVERHEAD_BYTES;
      assertResponseLimit(maxResponseBytes);
      const url = `${repositoryEndpoint(repository)}/git/blobs/${encodeURIComponent(blobSha)}`;
      const payload = await requestJson<unknown>(url, "blob_not_found", maxResponseBytes);
      if (!isBlobResponse(payload) || payload.sha.toLowerCase() !== blobSha.toLowerCase()) {
        throw new GitHubApiError("invalid_response");
      }
      if (payload.size > options.maxBytes) {
        throw new GitHubApiError("blob_too_large");
      }
      if (options.expectedSize !== undefined && payload.size !== options.expectedSize) {
        throw new GitHubApiError("invalid_response");
      }

      const compactBase64 = payload.content.replace(/[\r\n]/g, "");
      if (!isCanonicalBase64(compactBase64)) {
        throw new GitHubApiError("invalid_response");
      }
      const bytes = Buffer.from(compactBase64, "base64");
      if (
        bytes.toString("base64") !== compactBase64 ||
        bytes.byteLength !== payload.size ||
        bytes.byteLength > options.maxBytes
      ) {
        throw new GitHubApiError(bytes.byteLength > options.maxBytes ? "blob_too_large" : "invalid_response");
      }
      return bytes;
    },
  };
}

function repositoryEndpoint(repository: ParsedRepositoryUrl): string {
  return `${GITHUB_API_ORIGIN}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repository)}`;
}

function isRepositoryResponse(value: unknown): value is GitHubRepositoryResponse {
  if (!isRecord(value) || !isRecord(value.owner)) return false;
  return (
    Number.isSafeInteger(value.id) &&
    (value.id as number) > 0 &&
    typeof value.private === "boolean" &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.full_name === "string" &&
    value.full_name.length > 0 &&
    typeof value.owner.login === "string" &&
    value.owner.login.length > 0 &&
    (typeof value.default_branch === "string" || value.default_branch === null) &&
    (typeof value.description === "string" || value.description === null)
  );
}

function isCommitResponse(value: unknown): value is GitHubCommitResponse {
  return (
    isRecord(value) &&
    isSha(value.sha) &&
    isRecord(value.commit) &&
    isRecord(value.commit.tree) &&
    isSha(value.commit.tree.sha)
  );
}

function isTreeResponse(value: unknown): value is GitHubTreeResponse {
  return (
    isRecord(value) &&
    isSha(value.sha) &&
    typeof value.truncated === "boolean" &&
    Array.isArray(value.tree) &&
    value.tree.every(isTreeEntry)
  );
}

function isTreeEntry(value: unknown): value is GitHubTreeEntry {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    value.path.length > 0 &&
    typeof value.mode === "string" &&
    value.mode.length > 0 &&
    (value.type === "blob" || value.type === "tree" || value.type === "commit") &&
    isSha(value.sha) &&
    (value.size === undefined ||
      (Number.isSafeInteger(value.size) && (value.size as number) >= 0))
  );
}

function isBlobResponse(value: unknown): value is GitHubBlobResponse {
  return (
    isRecord(value) &&
    isSha(value.sha) &&
    Number.isSafeInteger(value.size) &&
    (value.size as number) >= 0 &&
    value.encoding === "base64" &&
    typeof value.content === "string"
  );
}

function isCanonicalBase64(value: string): boolean {
  return (
    value.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  );
}

async function readBodyBounded(response: Response, maximumBytes: number): Promise<Buffer> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maximumBytes) {
    await cancelResponseBody(response);
    throw new GitHubApiError("response_too_large");
  }

  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let receivedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new GitHubApiError("response_too_large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, receivedBytes);
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Discard cleanup errors; callers receive only the sanitized request result.
  }
}

function assertResponseLimit(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_API_RESPONSE_BYTES) {
    throw new RangeError("GitHub response size limit is outside the supported range.");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha(value: unknown): value is string {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function getRetryAfterSeconds(headers: Headers): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);

    const retryDate = Date.parse(retryAfter);
    if (Number.isFinite(retryDate)) {
      return Math.max(0, Math.ceil((retryDate - Date.now()) / 1_000));
    }
  }

  if (headers.get("x-ratelimit-remaining") === "0") {
    const resetSeconds = Number(headers.get("x-ratelimit-reset"));
    if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
      return Math.max(0, Math.ceil(resetSeconds - Date.now() / 1_000));
    }
  }

  return undefined;
}
