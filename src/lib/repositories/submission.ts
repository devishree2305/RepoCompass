import { hasJsonContentType, isSameOriginRequest } from "../api/request-headers";
import { reserveSubmission } from "../db/admission";
import {
  createGitHubClient,
  GitHubApiError,
  type GitHubCommit,
  type GitHubRepositoryMetadata,
} from "../github/client";
import {
  parseRepositoryRef,
  parseRepositoryUrl,
  RepositoryUrlError,
  type ParsedRepositoryUrl,
} from "../github/repository-url";
import {
  createRepositoryIndexingJob,
  type CreateRepositoryIndexingJobResult,
} from "../indexing/persistence";
import {
  findActiveIndexingJobByGitHubId,
  type ActiveIndexingJob,
} from "../indexing/queries";

export const MAX_SUBMISSION_BODY_BYTES = 4 * 1024;
const MAX_RETRY_AFTER_SECONDS = 60 * 60;

const SAFE_MESSAGES = {
  invalid_request: "The repository submission request is invalid.",
  cross_origin: "Cross-origin repository submissions are not allowed.",
  payload_too_large: "The repository submission request is too large.",
  unsupported_media_type: "The request must use application/json.",
  repository_not_found: "The public GitHub repository was not found.",
  ref_not_found: "The requested GitHub ref was not found.",
  empty_repository: "The GitHub repository has no commit to index.",
  indexing_in_progress: "This repository already has an active indexing job.",
  already_indexed: "This commit already has a successful indexed snapshot.",
  indexing_capacity_reached: "Indexing capacity is temporarily full. Try again later.",
  indexing_storage_full: "The indexing storage limit has been reached.",
  rate_limited: "Repository submissions are temporarily limited. Try again later.",
  github_rate_limited: "GitHub rate limited the indexing request. Try again later.",
  github_timeout: "GitHub did not respond in time.",
  github_unavailable: "GitHub could not provide the repository data.",
  service_unavailable: "The repository submission could not be completed right now.",
} as const;

export type RepositorySubmissionErrorCode = keyof typeof SAFE_MESSAGES;

export interface SubmissionRateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function createSubmissionRateLimiter(options: {
  capacity?: number;
  refillIntervalMs?: number;
  now?: () => number;
} = {}): () => SubmissionRateLimitDecision {
  const capacity = options.capacity ?? 10;
  const refillIntervalMs = options.refillIntervalMs ?? 6_000;
  const now = options.now ?? Date.now;
  if (!Number.isSafeInteger(capacity) || capacity <= 0 ||
      !Number.isSafeInteger(refillIntervalMs) || refillIntervalMs <= 0) {
    throw new RangeError("Submission rate limit values must be positive safe integers.");
  }

  let tokens = capacity;
  let lastRefill = now();
  return () => {
    const currentTime = now();
    const elapsed = Math.max(0, currentTime - lastRefill);
    tokens = Math.min(capacity, tokens + elapsed / refillIntervalMs);
    lastRefill = Math.max(lastRefill, currentTime);

    if (tokens >= 1) {
      tokens -= 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }

    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) * refillIntervalMs / 1_000)),
    };
  };
}

const processSubmissionRateLimit = createSubmissionRateLimiter();

export interface RepositorySubmissionDependencies {
  consumeRateLimit(): SubmissionRateLimitDecision;
  reserveSubmissionBudget(signal: AbortSignal): Promise<"allowed" | "limited" | "unavailable">;
  getRepository(repository: ParsedRepositoryUrl, signal: AbortSignal): Promise<GitHubRepositoryMetadata>;
  findActiveJob(githubRepoId: number): Promise<ActiveIndexingJob | null>;
  resolveCommit(
    repository: ParsedRepositoryUrl,
    defaultBranch: string | null,
    requestedRef: string | null,
    signal: AbortSignal,
  ): Promise<GitHubCommit>;
  createJob(input: {
    repository: GitHubRepositoryMetadata;
    requestedRef: string | null;
    commitSha: string;
  }): Promise<CreateRepositoryIndexingJobResult>;
}

const defaultDependencies: RepositorySubmissionDependencies = {
  consumeRateLimit: processSubmissionRateLimit,
  reserveSubmissionBudget: async (signal) => process.env.NODE_ENV === "production" ? reserveSubmission(signal) : "allowed",
  getRepository: (repository, signal) => createGitHubClient({ signal }).getRepository(repository),
  findActiveJob: (githubRepoId) => findActiveIndexingJobByGitHubId(githubRepoId),
  resolveCommit: (repository, defaultBranch, requestedRef, signal) =>
    createGitHubClient({ signal }).resolveCommit(repository, defaultBranch, requestedRef),
  createJob: (input) => createRepositoryIndexingJob(input),
};

interface RequestBody {
  repositoryUrl: string;
  ref: string | null;
}

export async function handleRepositorySubmission(
  request: Request,
  dependencies: RepositorySubmissionDependencies = defaultDependencies,
): Promise<Response> {
  const signal = request.signal;
  if (!isSameOriginRequest(request)) {
    return errorResponse(403, "cross_origin");
  }

  if (!hasJsonContentType(request.headers.get("content-type"))) {
    return errorResponse(415, "unsupported_media_type");
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) return errorResponse(400, "invalid_request");
    if (Number(contentLength) > MAX_SUBMISSION_BODY_BYTES) return errorResponse(413, "payload_too_large");
  }
  if (signal.aborted) return errorResponse(503, "service_unavailable");

  let bodyText: string;
  try {
    bodyText = await readBoundedUtf8Body(request);
  } catch (error) {
    if (signal.aborted) return errorResponse(503, "service_unavailable");
    if (error instanceof RequestBodyError && error.code === "payload_too_large") {
      return errorResponse(413, "payload_too_large");
    }
    return errorResponse(400, "invalid_request");
  }

  let body: RequestBody;
  try {
    body = parseSubmissionBody(JSON.parse(bodyText) as unknown);
  } catch {
    return errorResponse(400, "invalid_request");
  }

  let parsedRepository: ParsedRepositoryUrl;
  try {
    parsedRepository = parseRepositoryUrl(body.repositoryUrl);
    parseRepositoryRef(body.ref);
  } catch (error) {
    if (error instanceof RepositoryUrlError) return errorResponse(400, "invalid_request");
    return errorResponse(400, "invalid_request");
  }

  if (signal.aborted) return errorResponse(503, "service_unavailable");
  const rateLimit = dependencies.consumeRateLimit();
  if (!rateLimit.allowed) {
    return errorResponse(429, "rate_limited", {
      "Retry-After": String(clampRetryAfter(rateLimit.retryAfterSeconds)),
    });
  }

  // Reserve the production-wide submission budget before any GitHub request.
  // Failed upstream lookups still consume the reserved budget.
  if (signal.aborted) return errorResponse(503, "service_unavailable");
  try {
    const reservation = await dependencies.reserveSubmissionBudget(signal);
    if (signal.aborted) return errorResponse(503, "service_unavailable");
    if (reservation === "limited") {
      return errorResponse(429, "rate_limited", { "Retry-After": "60" });
    }
    if (reservation !== "allowed") return errorResponse(503, "service_unavailable");
  } catch {
    return errorResponse(503, "service_unavailable");
  }

  let repository: GitHubRepositoryMetadata;
  try {
    repository = await dependencies.getRepository(parsedRepository, signal);
  } catch (error) {
    if (signal.aborted) return errorResponse(503, "service_unavailable");
    return githubErrorResponse(error);
  }

  if (signal.aborted) return errorResponse(503, "service_unavailable");
  let activeJob: ActiveIndexingJob | null;
  try {
    activeJob = await dependencies.findActiveJob(repository.githubRepoId);
  } catch {
    return errorResponse(503, "service_unavailable");
  }
  if (signal.aborted) return errorResponse(503, "service_unavailable");
  if (activeJob) return activeJobResponse(activeJob);

  let commit: GitHubCommit;
  try {
    commit = await dependencies.resolveCommit(
      parsedRepository,
      repository.defaultBranch,
      body.ref,
      signal,
    );
  } catch (error) {
    if (signal.aborted) return errorResponse(503, "service_unavailable");
    return githubErrorResponse(error);
  }

  if (signal.aborted) return errorResponse(503, "service_unavailable");
  let result: CreateRepositoryIndexingJobResult;
  try {
    result = await dependencies.createJob({
      repository,
      requestedRef: body.ref,
      commitSha: commit.sha,
    });
  } catch {
    return errorResponse(503, "service_unavailable");
  }

  if (signal.aborted) return errorResponse(503, "service_unavailable");
  if (result.kind === "already_active") {
    try {
      activeJob = await dependencies.findActiveJob(repository.githubRepoId);
    } catch {
      return errorResponse(503, "service_unavailable");
    }
    if (signal.aborted) return errorResponse(503, "service_unavailable");
    return activeJob
      ? activeJobResponse(activeJob)
      : errorResponse(409, "indexing_in_progress");
  }
  if (result.kind === "already_indexed") return errorResponse(409, "already_indexed");
  if (result.kind === "capacity_reached") {
    return errorResponse(429, "indexing_capacity_reached", { "Retry-After": "60" });
  }
  if (result.kind === "storage_full") return errorResponse(409, "indexing_storage_full");
  if (result.kind !== "created") {
    return errorResponse(503, "service_unavailable");
  }

  const statusUrl = "/api/indexing-jobs/" + encodeURIComponent(result.job.id);
  return Response.json(
    {
      repository: {
        id: result.repository.id,
        owner: result.repository.owner,
        name: result.repository.name,
        canonicalFullName: result.repository.canonicalFullName,
        defaultBranch: result.repository.defaultBranch,
      },
      indexingJob: {
        id: result.job.id,
        status: result.job.status,
        requestedRef: result.job.requestedRef,
        commitSha: result.job.commitSha,
        filesTotal: result.job.filesTotal,
        filesProcessed: result.job.filesProcessed,
        statusUrl,
      },
    },
    {
      status: 202,
      headers: {
        "Cache-Control": "no-store",
        Location: statusUrl,
      },
    },
  );
}

function parseSubmissionBody(value: unknown): RequestBody {
  if (!isRecord(value)) throw new Error("invalid request body");
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "repositoryUrl" && key !== "ref")) {
    throw new Error("unexpected request field");
  }
  if (typeof value.repositoryUrl !== "string") throw new Error("repositoryUrl is required");
  if (value.ref !== undefined && value.ref !== null && typeof value.ref !== "string") {
    throw new Error("ref must be a string");
  }
  return { repositoryUrl: value.repositoryUrl, ref: value.ref ?? null };
}

class RequestBodyError extends Error {
  constructor(readonly code: "invalid_request" | "payload_too_large") {
    super(code);
  }
}

async function readBoundedUtf8Body(request: Request): Promise<string> {
  if (!request.body) throw new RequestBodyError("invalid_request");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > MAX_SUBMISSION_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new RequestBodyError("payload_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(receivedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new RequestBodyError("invalid_request");
  }
}

function activeJobResponse(job: ActiveIndexingJob): Response {
  return errorResponse(409, "indexing_in_progress", {}, {
    activeJob: {
      id: job.id,
      repositoryId: job.repositoryId,
      status: job.status,
      statusUrl: "/api/indexing-jobs/" + encodeURIComponent(job.id),
    },
  });
}

function githubErrorResponse(error: unknown): Response {
  if (!(error instanceof GitHubApiError)) return errorResponse(502, "github_unavailable");
  switch (error.code) {
    case "repository_not_found":
      return errorResponse(404, "repository_not_found");
    case "ref_not_found":
      return errorResponse(422, "ref_not_found");
    case "empty_repository":
      return errorResponse(422, "empty_repository");
    case "rate_limited":
      return errorResponse(503, "github_rate_limited", {
        "Retry-After": String(clampRetryAfter(error.retryAfterSeconds ?? 60)),
      });
    case "timeout":
      return errorResponse(504, "github_timeout");
    default:
      return errorResponse(502, "github_unavailable");
  }
}

function errorResponse(
  status: number,
  code: RepositorySubmissionErrorCode,
  headers: HeadersInit = {},
  extra: Record<string, unknown> = {},
): Response {
  return Response.json(
    { error: { code, message: SAFE_MESSAGES[code], ...extra } },
    { status, headers: { "Cache-Control": "no-store", ...headers } },
  );
}

function clampRetryAfter(value: number): number {
  if (!Number.isFinite(value)) return 60;
  return Math.max(1, Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
