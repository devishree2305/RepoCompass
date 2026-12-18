export interface ClientJobSummary {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  filesTotal: number | null;
  filesProcessed: number;
  progressPercent: number | null;
}

export interface ClientIndexingJob extends ClientJobSummary {
  repositoryId: string;
  repository?: { canonicalFullName: string };
  requestedRef: string | null;
  commitSha: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: { code: string; message: string } | null;
}

export interface ClientRepository {
  id: string;
  owner: string;
  name: string;
  canonicalFullName: string;
  defaultBranch: string | null;
  description: string | null;
  createdAt?: string;
  updatedAt?: string;
  activeJob: ClientJobSummary | null;
  latestSuccessfulSnapshot: {
    jobId: string;
    commitSha: string | null;
    finishedAt: string;
    fileCount: number;
  } | null;
}

export interface RepositoryPage {
  items: ClientRepository[];
  nextCursor: string | null;
}

export interface IndexingHistoryPage {
  items: ClientIndexingJob[];
  nextCursor: string | null;
}

export interface RepositoryDashboardModel {
  currentAttempt: ClientIndexingJob | null;
  latestSuccessfulSnapshot: ClientRepository["latestSuccessfulSnapshot"];
}

export type ClientApiResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string; activeRepositoryId?: string };

const SAFE_ERRORS: Record<string, string> = {
  invalid_request: "Enter a valid public GitHub repository URL and ref.",
  repository_not_found: "That public GitHub repository could not be found.",
  ref_not_found: "The requested branch, tag, or commit could not be found.",
  empty_repository: "This repository does not have a commit to index.",
  indexing_in_progress: "An indexing job is already active for this repository.",
  already_indexed: "This commit already has a successful indexed snapshot. Open the repository to explore it.",
  indexing_capacity_reached: "Indexing capacity is temporarily full. Try again later.",
  indexing_storage_full: "The indexing storage limit has been reached.",
  rate_limited: "Too many submissions. Wait a little and try again.",
  github_rate_limited: "GitHub is temporarily rate limiting requests. Try again shortly.",
  github_timeout: "GitHub did not respond in time. Please try again.",
  github_unavailable: "GitHub could not provide repository data right now.",
  service_unavailable: "RepoCompass is temporarily unavailable. Please try again.",
  cross_origin: "The request could not be verified. Refresh the page and try again.",
  owner_authorization_required: "An authorized owner session is required to submit a repository.",
  mutation_access_unavailable: "Repository submission access is unavailable. Contact the owner.",
  owner_access_rate_limited: "Access attempts are temporarily limited. Try again later.",
  payload_too_large: "The submission is too large.",
  unsupported_media_type: "The submission could not be sent in the expected format.",
  not_found: "The repository could not be found.",
  request_failed: "The request could not be completed. Please retry.",
};

const MAX_REF_LENGTH = 255;
const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const FORBIDDEN_REF = new Set(["~", "^", ":", "?", "*", "[", "]", "\\"]);

export function validateRepositorySubmission(repositoryUrl: string, ref: string): string | null {
  if (repositoryUrl.length === 0 || repositoryUrl.length > 2048 || repositoryUrl !== repositoryUrl.trim() ||
      /[\u0000-\u0020\u007f\\]/.test(repositoryUrl) || repositoryUrl.includes("?") || repositoryUrl.includes("#")) {
    return "Enter a valid public GitHub repository URL.";
  }
  const match = repositoryUrl.match(/^https:\/\/github\.com(?::443)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (!match) return "Use a public repository URL such as https://github.com/owner/repository.";
  let parsed: URL;
  try { parsed = new URL(repositoryUrl); } catch { return "Enter a valid public GitHub repository URL."; }
  const repository = match[2].replace(/\.git$/i, "");
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "github.com" || parsed.username ||
      parsed.password || (parsed.port && parsed.port !== "443") || !SEGMENT.test(match[1]) || !SEGMENT.test(repository)) {
    return "Use a public repository URL such as https://github.com/owner/repository.";
  }
  if (!ref) return null;
  if (ref.length > MAX_REF_LENGTH || ref !== ref.trim() || /[\u0000-\u0020\u007f]/.test(ref) ||
      [...ref].some((character) => FORBIDDEN_REF.has(character)) || ref === "@" || ref.startsWith("/") ||
      ref.endsWith("/") || ref.endsWith(".") || ref.includes("//") || ref.includes("..") || ref.includes("@{") ||
      ref.split("/").some((part) => part.startsWith(".") || part.toLowerCase().endsWith(".lock"))) {
    return "Enter a valid branch, tag, or commit ref.";
  }
  return null;
}

export function createSubmissionGate(): { tryAcquire(): boolean; release(): void } {
  let active = false;
  return {
    tryAcquire() { if (active) return false; active = true; return true; },
    release() { active = false; },
  };
}

/** Release the form's submission lock when client-side validation stops submission. */
export function validateSubmissionAndReleaseOnError(
  gate: { release(): void },
  repositoryUrl: string,
  ref: string,
): string | null {
  const error = validateRepositorySubmission(repositoryUrl, ref);
  if (error) gate.release();
  return error;
}

function safeError(code: unknown, fallback: string): string {
  return typeof code === "string" && SAFE_ERRORS[code] ? SAFE_ERRORS[code] : fallback;
}

async function readError(response: Response, fallback: string): Promise<ClientApiResult<never>> {
  let code: unknown;
  let activeRepositoryId: string | undefined;
  try {
    const payload: unknown = await response.json();
    if (isRecord(payload) && isRecord(payload.error)) {
      code = payload.error.code;
      if (isRecord(payload.error.activeJob) && typeof payload.error.activeJob.repositoryId === "string") {
        activeRepositoryId = payload.error.activeJob.repositoryId;
      }
    }
  } catch { /* Response content is untrusted and intentionally ignored. */ }
  return { ok: false, code: typeof code === "string" ? code : "request_failed", message: safeError(code, fallback), activeRepositoryId };
}

export async function submitRepository(
  input: { repositoryUrl: string; ref?: string },
  fetcher: typeof fetch = fetch,
): Promise<ClientApiResult<{ repositoryId: string }>> {
  const validationError = validateRepositorySubmission(input.repositoryUrl, input.ref ?? "");
  if (validationError) return { ok: false, code: "invalid_request", message: validationError };
  try {
    const response = await fetcher("/api/repositories", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input), cache: "no-store",
    });
    if (response.status === 202) {
      const payload: unknown = await response.json();
      if (isRecord(payload) && isRecord(payload.repository) && typeof payload.repository.id === "string") {
        return { ok: true, value: { repositoryId: payload.repository.id } };
      }
      return { ok: false, code: "invalid_response", message: "The submission response was incomplete. Please retry." };
    }
    return await readError(response, "The repository could not be submitted. Please try again.");
  } catch {
    return { ok: false, code: "network_error", message: "Could not reach RepoCompass. Check your connection and retry." };
  }
}

export async function fetchRepositoryPage(
  cursor: string | null,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ClientApiResult<RepositoryPage>> {
  const query = new URLSearchParams({ limit: "20" });
  if (cursor) query.set("cursor", cursor);
  try {
    const response = await fetcher(`/api/repositories?${query}`, { signal, cache: "no-store" });
    if (!response.ok) return readError(response, "Repositories could not be loaded. Please retry.");
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.items) ||
        !(payload.nextCursor === null || typeof payload.nextCursor === "string")) {
      return { ok: false, code: "invalid_response", message: "Repository data could not be read. Please retry." };
    }
    return { ok: true, value: { items: payload.items as ClientRepository[], nextCursor: payload.nextCursor } };
  } catch {
    if (signal.aborted) return { ok: false, code: "aborted", message: "Request cancelled." };
    return { ok: false, code: "network_error", message: "Repositories could not be loaded. Check your connection and retry." };
  }
}

export async function fetchRepository(
  repositoryId: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ClientApiResult<ClientRepository>> {
  try {
    const response = await fetcher(`/api/repositories/${encodeURIComponent(repositoryId)}`, { signal, cache: "no-store" });
    if (!response.ok) return readError(response, response.status === 404 ? "This repository could not be found." : "Repository details could not be loaded. Please retry.");
    const payload: unknown = await response.json();
    if (isRecord(payload) && isRecord(payload.repository)) return { ok: true, value: payload.repository as unknown as ClientRepository };
    return { ok: false, code: "invalid_response", message: "Repository details could not be read. Please retry." };
  } catch {
    if (signal.aborted) return { ok: false, code: "aborted", message: "Request cancelled." };
    return { ok: false, code: "network_error", message: "Repository details could not be loaded. Check your connection and retry." };
  }
}

export async function fetchIndexingJob(
  jobId: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ClientApiResult<ClientIndexingJob>> {
  try {
    const response = await fetcher(`/api/indexing-jobs/${encodeURIComponent(jobId)}`, { signal, cache: "no-store" });
    if (!response.ok) return readError(response, "Indexing status could not be refreshed.");
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !isClientIndexingJob(payload.indexingJob)) {
      return { ok: false, code: "invalid_response", message: "Indexing status could not be read. Please retry." };
    }
    return { ok: true, value: payload.indexingJob };
  } catch {
    if (signal.aborted) return { ok: false, code: "aborted", message: "Request cancelled." };
    return { ok: false, code: "network_error", message: "Indexing status could not be refreshed. Check your connection and retry." };
  }
}

export async function fetchIndexingHistoryPage(
  repositoryId: string,
  cursor: string | null,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ClientApiResult<IndexingHistoryPage>> {
  const query = new URLSearchParams({ limit: "20" });
  if (cursor) query.set("cursor", cursor);
  try {
    const response = await fetcher(`/api/repositories/${encodeURIComponent(repositoryId)}/indexing-jobs?${query}`, { signal, cache: "no-store" });
    if (!response.ok) return readError(response, "Indexing history could not be loaded. Please retry.");
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.items) ||
        !(payload.nextCursor === null || typeof payload.nextCursor === "string") ||
        !payload.items.every(isClientIndexingJob)) {
      return { ok: false, code: "invalid_response", message: "Indexing history could not be read. Please retry." };
    }
    return { ok: true, value: { items: payload.items, nextCursor: payload.nextCursor } };
  } catch {
    if (signal.aborted) return { ok: false, code: "aborted", message: "Request cancelled." };
    return { ok: false, code: "network_error", message: "Indexing history could not be loaded. Check your connection and retry." };
  }
}

export function mergeRepositories(existing: ClientRepository[], incoming: ClientRepository[]): ClientRepository[] {
  const ids = new Set(existing.map((item) => item.id));
  return [...existing, ...incoming.filter((item) => !ids.has(item.id) && Boolean(ids.add(item.id)))];
}

export function mergeIndexingHistory(existing: ClientIndexingJob[], incoming: ClientIndexingJob[]): ClientIndexingJob[] {
  const ids = new Set(existing.map((job) => job.id));
  return [...existing, ...incoming.filter((job) => !ids.has(job.id) && Boolean(ids.add(job.id)))];
}

/** Keep the successful snapshot read model independent from the newest attempt state. */
export function buildRepositoryDashboardModel(
  repository: ClientRepository,
  liveJob: ClientIndexingJob | null,
  latestHistoryJob: ClientIndexingJob | null,
): RepositoryDashboardModel {
  const activeId = repository.activeJob?.id;
  const currentAttempt = activeId
    ? liveJob?.id === activeId ? liveJob : latestHistoryJob?.id === activeId ? latestHistoryJob : null
    : latestHistoryJob;
  return { currentAttempt, latestSuccessfulSnapshot: repository.latestSuccessfulSnapshot };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isClientIndexingJob(value: unknown): value is ClientIndexingJob {
  if (!isRecord(value) || (value.repository !== undefined &&
      (!isRecord(value.repository) || typeof value.repository.canonicalFullName !== "string"))) return false;
  return typeof value.id === "string" && typeof value.repositoryId === "string" &&
    (value.status === "queued" || value.status === "running" || value.status === "succeeded" || value.status === "failed") &&
    (typeof value.requestedRef === "string" || value.requestedRef === null) &&
    (typeof value.commitSha === "string" || value.commitSha === null) &&
    typeof value.createdAt === "string" &&
    (typeof value.startedAt === "string" || value.startedAt === null) &&
    (typeof value.finishedAt === "string" || value.finishedAt === null) &&
    (typeof value.filesTotal === "number" || value.filesTotal === null) &&
    typeof value.filesProcessed === "number" &&
    (typeof value.progressPercent === "number" || value.progressPercent === null) &&
    (value.error === null || (isRecord(value.error) && typeof value.error.code === "string" && typeof value.error.message === "string"));
}
