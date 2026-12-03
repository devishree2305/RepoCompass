import {
  parseRepositoryRef,
  type ParsedRepositoryUrl,
} from "./repository-url";

const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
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
  | "truncated_tree";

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

/** Create a public, read-only client. Fetch injection keeps it deterministic in tests. */
export function createGitHubClient(options: GitHubClientOptions = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("GitHub request timeout must be a positive integer.");
  }

  async function requestJson<T>(
    url: string,
    notFoundCode: "repository_not_found" | "ref_not_found",
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": GITHUB_API_VERSION,
            "User-Agent": "RepoCompass",
          },
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted || isTimeoutError(error)) {
          throw new GitHubApiError("timeout");
        }
        throw new GitHubApiError("network_error");
      }

      if (response.status >= 300 && response.status < 400) {
        throw new GitHubApiError("redirect_rejected", { statusCode: response.status });
      }

      if (response.status === 404) {
        throw new GitHubApiError(notFoundCode, { statusCode: response.status });
      }

      if (response.status === 403 || response.status === 429) {
        const retryAfterSeconds = getRetryAfterSeconds(response.headers);
        if (response.status === 429 || retryAfterSeconds !== undefined) {
          throw new GitHubApiError("rate_limited", {
            statusCode: response.status,
            retryAfterSeconds: retryAfterSeconds ?? 60,
          });
        }
        throw new GitHubApiError("forbidden", { statusCode: response.status });
      }

      if (!response.ok) {
        throw new GitHubApiError("upstream_error", { statusCode: response.status });
      }

      try {
        return (await response.json()) as T;
      } catch (error) {
        if (controller.signal.aborted || isTimeoutError(error)) {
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
