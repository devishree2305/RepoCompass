import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";

import { isUuid } from "../api/pagination";
import {
  DEFAULT_INDEXING_LIMITS,
  inspectRepositoryFileBytes,
  isSafeRelativePosixPath,
} from "../indexing/file-selection";
import type { Citation, EvidenceDraft, Scope, Section } from "./contracts";

const MAX_EXCERPTS = 8;
const MAX_EXCERPT_BYTES = 2 * 1024;
const MAX_EXCERPT_SET_BYTES = 12 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_SECTIONS = 6;
const MAX_SECTION_BYTES = 2 * 1024;
const ID_PATTERN = /^e_[a-f0-9]{32}$/;
const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/g;

const SENSITIVE_DIRECTORY = /^(?:\.git|\.aws|\.ssh|\.gnupg|secrets|credentials|private-keys)$/i;
const SENSITIVE_NAME = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|auth\.json|credentials?(?:\..*)?|secrets?(?:\..*)?|(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|private_key)(?:\..*)?|.*(?:client[-_]?secret|service[-_]?account).*|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;
const ADDITIONAL_CREDENTIAL = /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{20,}|authorization\s*[:=]\s*["']?bearer[ \t]+[A-Za-z0-9._~-]{16,})/i;

export function isSafeExplanationText(text: string): boolean {
  return inspectRepositoryFileBytes(Buffer.from(text)).kind === "accepted" && !ADDITIONAL_CREDENTIAL.test(text);
}

export function prepareCitations(scope: Scope, drafts: readonly EvidenceDraft[], onScreened?: () => void): Citation[] {
  const citations: Citation[] = [];
  const safeContent = new Map<string, boolean>();
  let serializedBytes = 2; // JSON array delimiters.

  for (const draft of drafts.slice(0, MAX_EXCERPTS)) {
    if (!scopeMatches(scope, draft) || !isUuid(draft.fileId) || !isSafeRelativePosixPath(draft.path) ||
        !draft.path.isWellFormed()) continue;
    if (isSensitivePath(draft.path)) { onScreened?.(); continue; }
    const { content, startOffset, endOffset } = draft;
    if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset) ||
        startOffset < 0 || endOffset <= startOffset || endOffset > content.length ||
        !isBoundary(content, startOffset) || !isBoundary(content, endOffset)) continue;
    if (content.length > DEFAULT_INDEXING_LIMITS.maxFileBytes || !content.isWellFormed()) continue;
    const excerpt = content.slice(startOffset, endOffset);
    if (!excerpt.trim() || Buffer.byteLength(excerpt) > MAX_EXCERPT_BYTES) continue;
    if (!safeContent.has(content)) {
      safeContent.set(content, isSafeExplanationText(content));
    }
    if (!safeContent.get(content)) { onScreened?.(); continue; }
    if (citations.some((citation) => citation.fileId === draft.fileId &&
        citation.range.startOffset < endOffset && startOffset < citation.range.endOffset)) continue;

    const citation: Citation = {
      id: "e_" + randomUUID().replaceAll("-", ""),
      fileId: draft.fileId,
      path: draft.path,
      analysisRunId: draft.analysisRunId,
      kind: draft.kind,
      excerpt,
      range: {
        startOffset,
        endOffset,
        startLine: lineAt(content, startOffset),
        endLine: lineAt(content, endOffset),
      },
    };
    const addedBytes = Buffer.byteLength(JSON.stringify(citation)) + Number(citations.length > 0);
    if (serializedBytes + addedBytes > MAX_EXCERPT_SET_BYTES) continue;
    serializedBytes += addedBytes;
    citations.push(citation);
  }
  return citations;
}

function scopeMatches(scope: Scope, draft: EvidenceDraft): boolean {
  if (draft.repositoryId !== scope.repositoryId || draft.snapshotId !== scope.snapshotId) return false;
  switch (draft.kind) {
    case "path":
    case "source":
      return draft.analysisRunId === null;
    case "symbol":
    case "dependency":
      return scope.analysisRunId !== null && draft.analysisRunId === scope.analysisRunId;
    default:
      return false;
  }
}

function isSensitivePath(path: string): boolean {
  const parts = path.split("/");
  const basename = parts.pop()!;
  return SENSITIVE_NAME.test(basename) || parts.some((part) => SENSITIVE_DIRECTORY.test(part));
}

function isBoundary(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) &&
    !(before === 13 && after === 10);
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (const match of text.matchAll(LINE_BREAK)) {
    if (match.index >= offset) break;
    line++;
  }
  return line;
}

type ProviderResult =
  | { status: "answered"; sections: Section[]; citations: Citation[] }
  | { status: "insufficient_evidence" };

export function validateProviderOutput(raw: unknown, citations: readonly Citation[]): ProviderResult | null {
  if (typeof raw !== "string" || raw.length > MAX_OUTPUT_BYTES || Buffer.byteLength(raw) > MAX_OUTPUT_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!hasFields(parsed, ["status", "sections"]) || !Array.isArray(parsed.sections)) return null;
  if (parsed.status === "insufficient_evidence") {
    return parsed.sections.length === 0 ? { status: "insufficient_evidence" } : null;
  }
  if (parsed.status !== "answered" || parsed.sections.length === 0 || parsed.sections.length > MAX_SECTIONS) return null;

  const available = new Map(citations.map((citation) => [citation.id, citation]));
  const returned = new Map<string, Citation>();
  const sections: Section[] = [];
  for (const section of parsed.sections) {
    if (!hasFields(section, ["text", "evidenceIds"]) || !isAnswerText(section.text) ||
        !Array.isArray(section.evidenceIds) || section.evidenceIds.length === 0 ||
        section.evidenceIds.length > MAX_EXCERPTS) return null;

    const seen = new Set<string>();
    for (const id of section.evidenceIds) {
      if (typeof id !== "string" || !ID_PATTERN.test(id) || seen.has(id)) return null;
      const citation = available.get(id);
      if (!citation) return null;
      seen.add(id);
      returned.set(id, citation);
    }
    sections.push({ text: section.text, evidenceIds: [...seen] });
  }
  return { status: "answered", sections, citations: [...returned.values()] };
}

function isAnswerText(text: unknown): text is string {
  return typeof text === "string" && text.trim().length > 0 &&
    Buffer.byteLength(text) <= MAX_SECTION_BYTES && text.isWellFormed() &&
    // Newlines and tabs are allowed in prose.
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text);
}

function hasFields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
