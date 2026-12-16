import { Buffer } from "node:buffer";
import { isUuid } from "../api/pagination";
import { hasJsonContentType, isSameOriginRequest } from "../api/request-headers";
import { isRecord, type ExplanationRequest } from "./contracts";

const MAX_BODY_BYTES = 4096;
const ALLOWED_FIELDS = new Set(["question", "snapshotId", "analysisRunId", "focusFileId", "groqConsent"]);

export type RequestError = "cross_origin" | "unsupported_media_type" | "payload_too_large" | "invalid_request";

export function checkRequestHeaders(request: Request, repositoryId: string): RequestError | null {
  if (request.headers.get("origin") === null || !isSameOriginRequest(request)) return "cross_origin";
  const encoding = request.headers.get("content-encoding");
  if (!hasJsonContentType(request.headers.get("content-type")) ||
      (encoding !== null && encoding.toLowerCase() !== "identity")) return "unsupported_media_type";
  const length = request.headers.get("content-length");
  if (!isUuid(repositoryId) || (length !== null && !/^\d+$/.test(length))) return "invalid_request";
  return length !== null && Number(length) > MAX_BODY_BYTES ? "payload_too_large" : null;
}

export async function readExplanationRequest(
  request: Request,
  repositoryId: string,
  signal: AbortSignal,
): Promise<ExplanationRequest | RequestError> {
  const reader = request.body?.getReader();
  if (!reader) return "invalid_request";

  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  let complete = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (let reads = 0; reads <= MAX_BODY_BYTES; reads++) {
      if (signal.aborted) return "invalid_request";
      const chunk = await reader.read();
      if (signal.aborted) return "invalid_request";
      if (chunk.done) {
        complete = true;
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
        return parseBody(value, repositoryId) ?? "invalid_request";
      }
      if (chunk.value.byteLength > MAX_BODY_BYTES - size) return "payload_too_large";
      bytes.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    return "invalid_request";
  } catch {
    return "invalid_request";
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

function parseBody(value: unknown, repositoryId: string): ExplanationRequest | null {
  if (!isRecord(value) || Object.keys(value).some(key => !ALLOWED_FIELDS.has(key))) return null;
  const { question, snapshotId, analysisRunId, focusFileId, groqConsent } = value;
  if (typeof question !== "string" || typeof snapshotId !== "string" || !isUuid(snapshotId) ||
      (analysisRunId !== null && (typeof analysisRunId !== "string" || !isUuid(analysisRunId))) ||
      (focusFileId !== undefined && (typeof focusFileId !== "string" || !isUuid(focusFileId))) ||
      (groqConsent !== undefined && typeof groqConsent !== "boolean")) return null;

  const trimmed = question.trim();
  if (!trimmed || [...trimmed].length > 800 || Buffer.byteLength(trimmed) > 2048 ||
      /[\p{Cs}]/u.test(question) || /\p{Cc}/u.test(question.replace(/[\t\r\n]/g, ""))) return null;
  return {
    repositoryId: repositoryId.toLowerCase(),
    snapshotId: snapshotId.toLowerCase(),
    analysisRunId: analysisRunId?.toLowerCase() ?? null,
    question: trimmed,
    ...(groqConsent === undefined ? {} : { groqConsent }),
    ...(focusFileId === undefined ? {} : { focusFileId: focusFileId.toLowerCase() }),
  };
}
