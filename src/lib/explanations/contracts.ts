export interface ExplanationRequest {
  repositoryId: string;
  snapshotId: string;
  analysisRunId: string | null;
  question: string;
  focusFileId?: string;
  groqConsent?: boolean;
}

export interface Scope {
  repositoryId: string;
  snapshotId: string;
  commitSha: string;
  analysisRunId: string | null;
}

export interface Coverage {
  indexedFiles: number;
  storedTextFiles: number;
  analysis: { status: "succeeded" | "partial"; analyzedFiles: number; eligibleFiles: number } | null;
  retrieval: { truncated: boolean; searches: number; filesRead: number };
}

export type EvidenceKind = "path" | "source" | "symbol" | "dependency";

// Draft offsets are exclusive at the end and refer to original stored UTF-16 text.
export interface EvidenceDraft {
  repositoryId: string;
  snapshotId: string;
  fileId: string;
  path: string;
  analysisRunId: string | null;
  kind: EvidenceKind;
  content: string;
  startOffset: number;
  endOffset: number;
}

export interface Citation {
  id: string;
  fileId: string;
  path: string;
  analysisRunId: string | null;
  kind: EvidenceKind;
  excerpt: string;
  range: { startOffset: number; endOffset: number; startLine: number; endLine: number };
}

export interface Section {
  text: string;
  evidenceIds: string[];
}

export type RetrievalResult =
  | { kind: "ok"; scope: Scope; coverage: Coverage; evidence: EvidenceDraft[]; screenedFiles?: number }
  | { kind: "not_found" | "unavailable" };

export type ExplanationResult = { scope: Scope; coverage: Coverage } & (
  | { status: "answered"; generation: "fixture" | "live"; sections: Section[]; citations: Citation[] }
  | { status: "insufficient_evidence"; reason: "no_usable_evidence" | "evidence_too_narrow" }
);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
