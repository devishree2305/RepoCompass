import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RepositoryBrowser } from "../../components/repository-browser";
import { RepositoryDetailsPanel } from "../../components/repository-details-panel";
import { IndexingHistory } from "../../components/indexing-history";
import { IndexingStatus } from "../../components/indexing-status";
import {
  createSubmissionGate,
  buildRepositoryDashboardModel,
  fetchIndexingHistoryPage,
  fetchIndexingJob,
  fetchRepository,
  fetchRepositoryPage,
  mergeRepositories,
  mergeIndexingHistory,
  submitRepository,
  validateSubmissionAndReleaseOnError,
  validateRepositorySubmission,
  type ClientIndexingJob,
  type ClientRepository,
} from "./repositories";

const repository = (id: string): ClientRepository => ({
  id, owner: "octocat", name: id, canonicalFullName: `octocat/${id}`,
  defaultBranch: "main", description: null, activeJob: null, latestSuccessfulSnapshot: null,
});

const indexingJob = (id: string, status: ClientIndexingJob["status"] = "succeeded"): ClientIndexingJob => ({
  id, repositoryId: "repo-id", repository: { canonicalFullName: "octocat/repo" }, status,
  requestedRef: "main", commitSha: "abc123", createdAt: "2026-01-01T00:00:00.000000Z",
  startedAt: "2026-01-01T00:00:01.000000Z", finishedAt: "2026-01-01T00:00:02.000000Z",
  filesTotal: 2, filesProcessed: 1, progressPercent: 50, error: null,
});

describe("repository submission client", () => {
  it("accepts public GitHub repository URLs with optional git suffix and refs", () => {
    expect(validateRepositorySubmission("https://github.com/facebook/react", "feature/new-ui")).toBeNull();
    expect(validateRepositorySubmission("https://github.com:443/facebook/react", "")).toBeNull();
    expect(validateRepositorySubmission("https://github.com/facebook/react.git", "a1b2c3")).toBeNull();
    expect(validateRepositorySubmission("https://github.com/facebook/react/", "")).toBeNull();
  });

  it.each([
    ["http://github.com/owner/repo", ""],
    ["https://github.com.evil.test/owner/repo", ""],
    ["https://user@github.com/owner/repo", ""],
    ["https://github.com:444/owner/repo", ""],
    ["https://github.com/owner/repo/tree/main", ""],
    ["https://github.com/owner/%2e%2e", ""],
    ["https://github.com/owner/repo?tab=readme", ""],
    ["https://github.com/owner/repo", "../main"],
    ["https://github.com/owner/repo", "release.lock"],
  ])("rejects unsafe URL/ref inputs: %s %s", (url, ref) => {
    expect(validateRepositorySubmission(url, ref)).not.toBeNull();
  });

  it("prevents overlapping submissions and allows retry after release", () => {
    const gate = createSubmissionGate();
    expect(gate.tryAcquire()).toBe(true);
    expect(gate.tryAcquire()).toBe(false);
    gate.release();
    expect(gate.tryAcquire()).toBe(true);
  });

  it("releases the submission gate after client-side validation rejects a request", () => {
    const gate = createSubmissionGate();
    expect(gate.tryAcquire()).toBe(true);
    expect(validateSubmissionAndReleaseOnError(gate, "https://example.com/repo", "")).toBeTruthy();
    expect(gate.tryAcquire()).toBe(true);
  });

  it("posts the approved request shape and returns the repository destination", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      repository: { id: "repo-id" }, indexingJob: { id: "job-id", status: "queued" },
    }), { status: 202 }));
    const result = await submitRepository({ repositoryUrl: "https://github.com/octocat/Hello-World", ref: "main" }, fetcher);
    expect(result).toEqual({ ok: true, value: { repositoryId: "repo-id" } });
    expect(fetcher).toHaveBeenCalledWith("/api/repositories", expect.objectContaining({
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryUrl: "https://github.com/octocat/Hello-World", ref: "main" }),
      cache: "no-store",
    }));
  });

  it("does not send invalid submissions", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const result = await submitRepository({ repositoryUrl: "https://example.com/repo" }, fetcher);
    expect(result).toMatchObject({ ok: false, code: "invalid_request" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("maps active conflicts to fixed copy and retains only the active repository link", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      error: { code: "indexing_in_progress", message: "secret internal text", activeJob: { repositoryId: "repo-id" } },
    }), { status: 409 }));
    const result = await submitRepository({ repositoryUrl: "https://github.com/octocat/repo" }, fetcher);
    expect(result).toMatchObject({ ok: false, code: "indexing_in_progress", activeRepositoryId: "repo-id" });
    expect(result.ok && result.value).toBeFalsy();
    if (!result.ok) expect(result.message).not.toContain("secret internal text");
  });

  it("maps rate limits, unavailable services, and network errors safely", async () => {
    const limited = await submitRepository({ repositoryUrl: "https://github.com/octocat/repo" }, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { code: "github_rate_limited", message: "raw" } }), { status: 503 })));
    expect(limited).toMatchObject({ ok: false, code: "github_rate_limited" });
    if (!limited.ok) expect(limited.message).not.toBe("raw");
    const unavailable = await submitRepository({ repositoryUrl: "https://github.com/octocat/repo" }, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { code: "service_unavailable" } }), { status: 503 })));
    expect(unavailable).toMatchObject({ ok: false, code: "service_unavailable" });
    const network = await submitRepository({ repositoryUrl: "https://github.com/octocat/repo" }, vi.fn<typeof fetch>().mockRejectedValue(new Error("private diagnostic")));
    expect(network).toMatchObject({ ok: false, code: "network_error" });
    if (!network.ok) expect(network.message).not.toContain("private diagnostic");
  });

  it.each([
    [401, "owner_authorization_required", "An authorized owner session is required to submit a repository."],
    [503, "mutation_access_unavailable", "Repository submission access is unavailable. Contact the owner."],
    [429, "owner_access_rate_limited", "Access attempts are temporarily limited. Try again later."],
    [409, "already_indexed", "This commit already has a successful indexed snapshot. Open the repository to explore it."],
    [429, "indexing_capacity_reached", "Indexing capacity is temporarily full. Try again later."],
    [409, "indexing_storage_full", "The indexing storage limit has been reached."],
  ] as const)("maps access and capacity status %i / %s to safe copy", async (status, code, message) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code, message: "private diagnostic" } }, { status }));
    const result = await submitRepository({ repositoryUrl: "https://github.com/octocat/repo" }, fetcher);
    expect(result).toMatchObject({ ok: false, code, message });
    expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({ "Content-Type": "application/json" });
  });
});

describe("repository listing client", () => {
  it("requests the first page and follows an opaque keyset cursor", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [repository("one")], nextCursor: "opaque.cursor" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [repository("two")], nextCursor: null })));
    const controller = new AbortController();
    const first = await fetchRepositoryPage(null, controller.signal, fetcher);
    const second = await fetchRepositoryPage("opaque.cursor", controller.signal, fetcher);
    expect(first.ok && first.value).toMatchObject({ nextCursor: "opaque.cursor" });
    expect(second.ok && second.value).toMatchObject({ nextCursor: null });
    expect(fetcher.mock.calls[0]?.[0]).toBe("/api/repositories?limit=20");
    expect(fetcher.mock.calls[1]?.[0]).toBe("/api/repositories?limit=20&cursor=opaque.cursor");
  });

  it("deduplicates pages while retaining stable first-seen order", () => {
    expect(mergeRepositories([repository("one"), repository("two")], [repository("two"), repository("three")]).map((item) => item.id))
      .toEqual(["one", "two", "three"]);
  });

  it("returns safe retry states for server and network failures", async () => {
    const controller = new AbortController();
    const unavailable = await fetchRepositoryPage(null, controller.signal, vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 503 })));
    expect(unavailable).toMatchObject({ ok: false, code: "request_failed" });
    const offline = await fetchRepositoryPage(null, controller.signal, vi.fn<typeof fetch>().mockRejectedValue(new Error("private diagnostic")));
    expect(offline).toMatchObject({ ok: false, code: "network_error" });
    if (!offline.ok) expect(offline.message).not.toContain("private diagnostic");
  });

  it("ignores cancelled requests without exposing an error state", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await fetchRepositoryPage(null, controller.signal, vi.fn<typeof fetch>().mockRejectedValue(new Error("aborted")));
    expect(result).toMatchObject({ ok: false, code: "aborted" });
  });
});

describe("repository detail client", () => {
  it("loads a repository summary and maps missing records safely", async () => {
    const controller = new AbortController();
    const loaded = await fetchRepository("repo-id", controller.signal, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ repository: repository("one") }))));
    expect(loaded.ok && loaded.value.canonicalFullName).toBe("octocat/one");
    const missing = await fetchRepository("missing", controller.signal, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 })));
    expect(missing).toMatchObject({ ok: false, code: "not_found", message: "The repository could not be found." });
  });

  it("reads the actual job status contract and maps unavailable responses safely", async () => {
    const controller = new AbortController();
    const job = indexingJob("job-id", "running");
    const loaded = await fetchIndexingJob("job-id", controller.signal, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ indexingJob: job }))));
    expect(loaded).toMatchObject({ ok: true, value: { status: "running", requestedRef: "main", commitSha: "abc123" } });
    const failed = await fetchIndexingJob("job-id", controller.signal, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { code: "service_unavailable" } }), { status: 503 })));
    expect(failed).toMatchObject({ ok: false, message: "RepoCompass is temporarily unavailable. Please try again." });
  });

  it("loads cursor-paginated indexing history and tolerates its public route shape", async () => {
    const controller = new AbortController();
    const historyItem = indexingJob("history-id");
    delete historyItem.repository;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ repositoryId: "repo-id", items: [historyItem], nextCursor: null })));
    const page = await fetchIndexingHistoryPage("repo-id", "opaque.cursor", controller.signal, fetcher);
    expect(page).toMatchObject({ ok: true, value: { items: [{ id: "history-id" }], nextCursor: null } });
    expect(fetcher).toHaveBeenCalledWith("/api/repositories/repo-id/indexing-jobs?limit=20&cursor=opaque.cursor", expect.any(Object));
  });

  it("maps indexing history service failures to fixed safe copy", async () => {
    const controller = new AbortController();
    const result = await fetchIndexingHistoryPage("repo-id", null, controller.signal, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { code: "service_unavailable", message: "raw database details" } }), { status: 503 })));
    expect(result).toMatchObject({ ok: false, code: "service_unavailable", message: "RepoCompass is temporarily unavailable. Please try again." });
    if (!result.ok) expect(result.message).not.toContain("raw database details");
  });

  it("deduplicates indexing history pages and preserves the prior successful snapshot after a failed attempt", () => {
    expect(mergeIndexingHistory([indexingJob("one"), indexingJob("two")], [indexingJob("two"), indexingJob("three")]).map((item) => item.id))
      .toEqual(["one", "two", "three"]);
    const repo = { ...repository("repo-id"), latestSuccessfulSnapshot: { jobId: "success", commitSha: "goodsha", finishedAt: "finished", fileCount: 7 } };
    const model = buildRepositoryDashboardModel(repo, null, indexingJob("failed-attempt", "failed"));
    expect(model.currentAttempt?.status).toBe("failed");
    expect(model.latestSuccessfulSnapshot).toEqual(repo.latestSuccessfulSnapshot);
    const activeRepository = { ...repo, activeJob: { id: "active-job", status: "running" as const, filesTotal: null, filesProcessed: 0, progressPercent: null } };
    const activeModel = buildRepositoryDashboardModel(activeRepository, indexingJob("active-job", "running"), indexingJob("previous-failure", "failed"));
    expect(activeModel.currentAttempt?.id).toBe("active-job");
    expect(activeModel.latestSuccessfulSnapshot).toEqual(repo.latestSuccessfulSnapshot);
  });

  it("renders accessible loading states for the repository list and summary", () => {
    const listMarkup = renderToStaticMarkup(createElement(RepositoryBrowser));
    const detailMarkup = renderToStaticMarkup(createElement(RepositoryDetailsPanel, { repositoryId: "repo-id" }));
    expect(listMarkup).toContain('role="status"');
    expect(listMarkup).toContain("Loading repositories");
    expect(detailMarkup).toContain('role="status"');
    expect(detailMarkup).toContain("Loading repository");
    const historyMarkup = renderToStaticMarkup(createElement(IndexingHistory, { repositoryId: "repo-id", onLatestJob: () => undefined, onLoaded: () => undefined }));
    expect(historyMarkup).toContain('role="status"');
    expect(historyMarkup).toContain("Loading indexing history");
  });

  it("renders an accessible indeterminate progress indicator while totals are unknown", () => {
    const markup = renderToStaticMarkup(createElement(IndexingStatus, {
      jobId: "job-id", initialSummary: { id: "job-id", status: "queued", filesTotal: null, filesProcessed: 0, progressPercent: null },
      onTerminal: () => undefined, onJobUpdate: () => undefined,
    }));
    expect(markup).toContain('aria-label="Indexing progress, total file count is not yet known"');
    expect(markup).not.toContain("value=\"");
    expect(markup).toContain("Waiting in queue");
  });
});
