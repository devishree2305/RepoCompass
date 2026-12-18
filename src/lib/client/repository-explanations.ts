import type { Citation, ExplanationRequest, ExplanationResult } from "../explanations/contracts";
import type { ExplorerApiResult, FileContent, PinnedFile } from "./file-explorer";

export type ExplainScope = { repositoryId: string; snapshotId: string | null; analysisRunId: string | null };
export type ExplainError = { code: string; message: string };
export type ExplainRequest = ExplanationRequest & { groqConsent?: boolean };

const failure = (code: string, message: string): { ok: false; error: ExplainError } => ({ ok: false, error: { code, message } });

export function validQuestion(question: string) {
  const text = question.trim();
  return Boolean(text) && [...text].length <= 800 && new TextEncoder().encode(text).length <= 2048 &&
    !/[\p{Cs}]/u.test(text) && !/\p{Cc}/u.test(text.replace(/[\t\r\n]/g, ""));
}

export function isExplanationResult(value: unknown, request: ExplainRequest): value is ExplanationResult {
  if (!value || typeof value !== "object") return false;
  const v = value as ExplanationResult;
  if (!v.scope || v.scope.repositoryId !== request.repositoryId || v.scope.snapshotId !== request.snapshotId ||
      v.scope.analysisRunId !== request.analysisRunId || typeof v.scope.commitSha !== "string" || !v.coverage) return false;
  const c = v.coverage;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!count(c.indexedFiles) || !count(c.storedTextFiles) || !c.retrieval || !count(c.retrieval.searches) ||
      !count(c.retrieval.filesRead) || typeof c.retrieval.truncated !== "boolean" ||
      (c.analysis !== null && (!c.analysis || !["succeeded", "partial"].includes(c.analysis.status) ||
        !count(c.analysis.analyzedFiles) || !count(c.analysis.eligibleFiles)))) return false;
  if (v.status === "insufficient_evidence") return ["no_usable_evidence", "evidence_too_narrow"].includes(v.reason);
  if (v.status !== "answered" || !["fixture", "live"].includes(v.generation) || !Array.isArray(v.citations) ||
      !Array.isArray(v.sections) || !v.sections.length || v.sections.length > 6 || !v.citations.length || v.citations.length > 8) return false;
  const ids = new Set<string>();
  for (const item of v.citations) {
    if (!item || typeof item.id !== "string" || !/^e_[a-f0-9]{32}$/.test(item.id) || ids.has(item.id) ||
        typeof item.fileId !== "string" || typeof item.path !== "string" || typeof item.excerpt !== "string" ||
        !["path", "source", "symbol", "dependency"].includes(item.kind) ||
        !citationMatchesRun(item, request.analysisRunId) || !item.range ||
        !count(item.range.startOffset) || !count(item.range.endOffset) || item.range.endOffset <= item.range.startOffset ||
        !count(item.range.startLine) || !count(item.range.endLine) || item.range.startLine < 1 || item.range.endLine < item.range.startLine) return false;
    ids.add(item.id);
  }
  return v.sections.every(s => s && typeof s.text === "string" && Array.isArray(s.evidenceIds) && s.evidenceIds.length > 0 && s.evidenceIds.every(id => ids.has(id)));
}

function citationMatchesRun(item: Citation, analysisRunId: string | null): boolean {
  if (item.kind === "path" || item.kind === "source") return item.analysisRunId === null;
  return analysisRunId !== null && item.analysisRunId === analysisRunId;
}

export async function readExplanationCitation(
  scope: Pick<ExplanationRequest, "repositoryId" | "snapshotId">,
  citation: Citation,
  readFile: (pin: PinnedFile, signal: AbortSignal) => Promise<ExplorerApiResult<FileContent>>,
  signal: AbortSignal,
): Promise<ExplorerApiResult<FileContent>> {
  const aborted = { ok: false, code: "aborted", message: "Request cancelled." } as const;
  if (signal.aborted) return aborted;
  try {
    const { repositoryId, snapshotId } = scope;
    const { fileId, path, range: { startOffset, endOffset }, excerpt } = citation;
    const result = await readFile({ repositoryId, snapshotId, fileId, path }, signal);
    if (signal.aborted) return aborted;
    if (!result.ok) return result;
    const file = result.value;
    if (file.repositoryId !== repositoryId || file.snapshot.id !== snapshotId ||
        file.file.fileId !== fileId || file.file.path !== path || endOffset > file.file.content.length ||
        file.file.content.slice(startOffset, endOffset) !== excerpt) {
      return { ok: false, code: "invalid_response", message: "The source location could not be verified." };
    }
    return result;
  } catch {
    return signal.aborted ? aborted : { ok: false, code: "network_error", message: "Source could not be loaded." };
  }
}

export async function askRepository(request: ExplainRequest, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  if (!validQuestion(request.question)) return failure("invalid_request", "Enter a question of at most 800 characters.");
  try {
    const response = await fetcher(`/api/repositories/${encodeURIComponent(request.repositoryId)}/explanations`, {
      method: "POST", headers: { "Content-Type": "application/json" }, signal, redirect: "error", cache: "no-store",
      body: JSON.stringify({ snapshotId: request.snapshotId, analysisRunId: request.analysisRunId, question: request.question.trim(),
        ...(request.focusFileId ? { focusFileId: request.focusFileId } : {}), ...(request.groqConsent ? { groqConsent: true } : {}) }),
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
      if (code === "quota_exceeded" || code === "capacity_exceeded") return failure(String(code), "Explanation capacity is exhausted or busy. Try again later.");
      if (code === "consent_required") return failure(code, "Consent to send the question and selected excerpts to Groq is required.");
      if (code === "provider_unavailable") return failure(code, "Explanation generation is unavailable.");
      if (code === "owner_authorization_required") return failure(code, "An authorized owner session is required to request explanations.");
      if (code === "mutation_access_unavailable") return failure(code, "Explanation access is unavailable. Contact the owner.");
      if (code === "owner_access_rate_limited") return failure(code, "Access attempts are temporarily limited. Try again later.");
      if (code === "cross_origin") return failure(code, "The request could not be verified. Refresh the page and try again.");
      if (code === "deadline_exceeded") return failure(code, "The request timed out. You can try again.");
      return failure(typeof code === "string" ? code : "request_failed", "The explanation could not be completed.");
    }
    return isExplanationResult(body, request) ? { ok: true as const, value: body } : failure("invalid_response", "The explanation response could not be verified.");
  } catch {
    return failure(signal.aborted ? "aborted" : "request_failed", signal.aborted ? "Request cancelled." : "The explanation could not be completed.");
  }
}
