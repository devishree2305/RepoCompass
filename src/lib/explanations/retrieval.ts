import { isUuid } from "../api/pagination";
import { inspectRepositoryFileBytes, isSafeRelativePosixPath } from "../indexing/file-selection";
import { MAX_STORED_CONTENT_BYTES, type RepositoryFileContentResult } from "../repositories/file-content-query";
import { parseSearch, type Search } from "../search/params";
import { searchExplanationPage } from "../search/service";
import { isRecord, type EvidenceDraft, type ExplanationRequest, type RetrievalResult, type Scope } from "./contracts";
import { readExplanationFile, readExplanationReferences, readExplanationScope, type PinnedCoverage } from "./reads";

const MAX_TERMS = 2;
const SEARCH_LIMIT = 5;
const MAX_FILES = 4;
const MAX_EXCERPTS = 8;
const MAX_EXCERPT_BYTES = 2 * 1024;
const SEARCH_RESPONSE_BYTES = 128 * 1024;
const RETRIEVAL_MS = 5_000;
const SEARCH_PHASE_MS = 3_500;
const STOP_WORDS = new Set((
  "a an and are about as be by can code could did do does for from have how i in is it me of on or please repository " +
  "should show tell than that the their this to use using was were what when where which who why will with would you explain works work file selected responsibilities responsibility purpose role roles overview summarize"
).split(" "));
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|auth\.json|\.aws|\.ssh|\.gnupg|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|private-keys|(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|private_key)(?:\.[^/]*)?|[^/]*(?:client[-_]?secret|service[-_]?account)[^/]*)(?:\/|$)|\.(?:pem|key|p12|pfx|jks|keystore)$/i;

interface RetrievalDependencies {
  search: (query: Search, signal: AbortSignal) => Promise<Response>;
  scope: (input: ExplanationRequest, signal: AbortSignal) => Promise<PinnedCoverage | null>;
  file: (scope: Scope, fileId: string, signal: AbortSignal) => Promise<RepositoryFileContentResult>;
  references: typeof readExplanationReferences;
}
const defaults: RetrievalDependencies = {
  search: searchExplanationPage, scope: readExplanationScope, file: readExplanationFile, references: readExplanationReferences,
};

function foldAscii(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface QuestionTerm { text: string; quoted: boolean }

function rankedQuestionTerms(question: string, limit: number): QuestionTerm[] {
  const found = new Map<string, QuestionTerm & { score: number; index: number }>();
  for (const match of question.matchAll(/\x60([^\x60]+)\x60|"([^"]+)"|([\p{L}\p{N}_$@][\p{L}\p{N}\p{M}_$@./-]*)/gu)) {
    const quoted = match[1] ?? match[2];
    const text = quoted?.trim() ?? match[3].replace(/[./-]+$/, "");
    const length = [...text].length;
    if (length < 2 || length > 128 || Buffer.byteLength(text) > 512 ||
        /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text) || (!quoted && STOP_WORDS.has(foldAscii(text)))) continue;
    const score = quoted ? 100 : /\/|\.\p{L}{1,6}$/u.test(text) ? 80 :
      /[\w][A-Z]|[_$]/.test(text) ? 60 : Math.min(length, 20);
    if ((found.get(text)?.score ?? -1) < score) found.set(text, { text, quoted: quoted !== undefined, score, index: match.index });
  }
  return [...found.values()].sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit).map(({ text, quoted }) => ({ text, quoted }));
}

export function extractQuestionTerms(question: string): string[] {
  return rankedQuestionTerms(question, MAX_TERMS).map(term => term.text);
}

function searchQuery(input: ExplanationRequest, mode: Search["mode"], term: string): Search | null {
  const url = new URL("http://localhost/");
  url.search = new URLSearchParams({ snapshotId: input.snapshotId, mode, q: term, limit: String(SEARCH_LIMIT) }).toString();
  if (mode === "symbol" && input.analysisRunId) url.searchParams.set("analysisRunId", input.analysisRunId);
  return parseSearch(input.repositoryId, url);
}

type Hit = {
  fileId: string;
  path: string;
  mode: Search["mode"];
  term: string;
  termIndex: number;
  pageIndex: number;
  name?: string;
  range?: { startOffset: number; endOffset: number };
};

interface Candidate {
  fileId: string;
  path: string | null;
  focus: boolean;
  hits: Hit[];
}

const offset = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

async function readSearchPage(response: Response, query: Search, scope: Scope, termIndex: number) {
  const text = await response.text();
  if (Buffer.byteLength(text) > SEARCH_RESPONSE_BYTES) throw new Error("Search page exceeds evidence limit.");
  const body: unknown = JSON.parse(text);
  if (!isRecord(body) || body.repositoryId !== query.repositoryId || body.snapshotId !== query.snapshotId ||
      body.analysisRunId !== query.analysisRunId || body.commitSha !== scope.commitSha ||
      body.mode !== query.mode || !isRecord(body.filters) || body.filters.directory !== null || body.filters.language !== null ||
      !Array.isArray(body.items) || body.items.length > SEARCH_LIMIT ||
      !(body.nextCursor === null || (typeof body.nextCursor === "string" && /^[\w-]{1,1024}$/.test(body.nextCursor)))) {
    throw new Error("Unpinned or malformed search page.");
  }
  const hits = body.items.map((item: unknown, pageIndex): Hit => {
    if (!isRecord(item) || typeof item.fileId !== "string" || !isUuid(item.fileId) || !isSafeRelativePosixPath(item.path)) {
      throw new Error("Invalid search file identity.");
    }
    const hit: Hit = { fileId: item.fileId, path: item.path, mode: query.mode, term: query.q, termIndex, pageIndex };
    if (query.mode === "path") return hit;
    if (query.mode === "source") {
      if (!isRecord(item.location)) throw new Error("Invalid source search location.");
      const { startOffset, endOffset } = item.location;
      if (!offset(startOffset) || !offset(endOffset) || endOffset - startOffset !== query.q.length) {
        throw new Error("Invalid source search range.");
      }
      return { ...hit, range: { startOffset, endOffset } };
    }
    if (typeof item.name !== "string" || item.name.length === 0 || !isRecord(item.range) ||
        !isRecord(item.range.start) || !isRecord(item.range.end) ||
        !offset(item.range.start.offset) || !offset(item.range.end.offset) || item.range.start.offset >= item.range.end.offset) {
      throw new Error("Invalid symbol search range.");
    }
    return { ...hit, name: item.name, range: { startOffset: item.range.start.offset, endOffset: item.range.end.offset } };
  });
  return { hits, truncated: body.nextCursor !== null };
}

function hitScore(hit: Hit): number {
  const term = foldAscii(hit.term);
  const path = foldAscii(hit.path);
  const fileName = path.slice(path.lastIndexOf("/") + 1);
  let base = 0;
  switch (hit.mode) {
    case "path": base = path === term || fileName === term ? 48 : 25; break;
    case "symbol": base = foldAscii(hit.name ?? "") === term ? 64 : 35; break;
    case "source": base = 56; break;
  }
  return base - hit.termIndex * 10 - hit.pageIndex;
}

function candidateScore(candidate: Candidate): number {
  return (candidate.focus ? 100 : 0) + Math.max(0, ...candidate.hits.map(hitScore)) +
    2 * new Set(candidate.hits.map((hit) => hit.mode)).size;
}

function addHit(candidates: Map<string, Candidate>, hit: Hit) {
  const candidate = candidates.get(hit.fileId);
  if (!candidate) {
    candidates.set(hit.fileId, { fileId: hit.fileId, path: hit.path, focus: false, hits: [hit] });
    return;
  }
  if (candidate.path !== null && candidate.path !== hit.path) throw new Error("Conflicting search file identity.");
  candidate.path = hit.path;
  const duplicate = candidate.hits.some((prior) => prior.mode === hit.mode && prior.term === hit.term &&
    prior.range?.startOffset === hit.range?.startOffset && prior.range?.endOffset === hit.range?.endOffset);
  if (!duplicate) candidate.hits.push(hit);
}

function nextBoundary(content: string, position: number) {
  if (content[position] === "\r" && content[position + 1] === "\n") return position + 2;
  return position + ((content.codePointAt(position) ?? 0) > 0xffff ? 2 : 1);
}

function validBoundary(content: string, position: number) {
  if (!offset(position) || position > content.length) return false;
  const right = content.charCodeAt(position);
  const left = content.charCodeAt(position - 1);
  return !(right >= 0xdc00 && right <= 0xdfff && left >= 0xd800 && left <= 0xdbff) &&
    !(content[position - 1] === "\r" && content[position] === "\n");
}

function validRange(content: string, startOffset: number, endOffset: number) {
  return startOffset < endOffset && validBoundary(content, startOffset) && validBoundary(content, endOffset);
}

function sourceWindow(content: string, start: number, end: number, maxBytes: number, trailingLimit = 4) {
  const lookback = maxBytes < MAX_EXCERPT_BYTES ? 64 : 256;
  const lineContext = content.slice(Math.max(0, start - lookback), start);
  const lastLineBreak = Math.max(
    lineContext.lastIndexOf("\r"), lineContext.lastIndexOf("\n"),
    lineContext.lastIndexOf("\u2028"), lineContext.lastIndexOf("\u2029"),
  );
  let startOffset = start - lineContext.length + lastLineBreak + 1;
  if (!validBoundary(content, startOffset)) startOffset++;
  let endOffset = startOffset;
  let bytes = 0;
  let trailingLines = 0;
  while (endOffset < content.length) {
    const nextOffset = nextBoundary(content, endOffset);
    const unit = content.slice(endOffset, nextOffset);
    bytes += Buffer.byteLength(unit);
    if (bytes > maxBytes) break;
    if (endOffset >= end && /[\r\n\u2028\u2029]/u.test(unit)) trailingLines++;
    endOffset = nextOffset;
    if (trailingLines >= trailingLimit) break;
  }
  return { startOffset, endOffset };
}

// Rank local passages using the broader question vocabulary without issuing
// more searches. All offsets still refer to the original, unnormalized text.
function localPassage(content: string, terms: readonly QuestionTerm[], maxBytes: number) {
  const text = foldAscii(content);
  const quotedKeys = new Set(terms.filter(term => term.quoted).map(term => foldAscii(term.text)));
  const seen = new Set<string>();
  const needles = terms.flatMap(term => {
    const key = foldAscii(term.text);
    if (!term.quoted && (quotedKeys.has(key) || seen.has(key))) return [];
    if (!term.quoted) seen.add(key);
    return [{ value: term.quoted ? term.text : key, haystack: term.quoted ? content : text }];
  });
  let best: { startOffset: number; endOffset: number; matches: number; weight: number } | undefined;
  const anchors = new Set<number>();
  for (const { value, haystack } of needles) {
    let from = 0;
    for (let occurrence = 0; occurrence < 8; occurrence++) {
      const at = haystack.indexOf(value, from);
      if (at === -1) break;
      anchors.add(at);
      from = at + value.length;
    }
  }
  for (const anchor of anchors) {
    const prefix = content.slice(Math.max(0, anchor - 192), anchor);
    // Aim to capture surrounding statements, while bounding both the lines and bytes.
    const breaks = [...prefix.matchAll(/\r\n|[\r\n\u2028\u2029]/g)];
    const preceding = breaks.at(-4);
    let startOffset = preceding
      ? anchor - prefix.length + preceding.index + preceding[0].length
      : anchor - prefix.length;
    if (!validBoundary(content, startOffset)) startOffset++;
    let endOffset = startOffset, bytes = 0, linesAfter = 0;
    while (endOffset < content.length && linesAfter < 8) {
      const next = nextBoundary(content, endOffset);
      const unit = content.slice(endOffset, next);
      bytes += Buffer.byteLength(unit);
      if (bytes > maxBytes) break;
      if (endOffset >= anchor && /[\r\n\u2028\u2029]/.test(unit)) linesAfter++;
      endOffset = next;
    }
    if (endOffset <= anchor) continue;
    let matches = 0, weight = 0;
    for (const [index, { value, haystack }] of needles.entries()) {
      if (!haystack.slice(startOffset, endOffset).includes(value)) continue;
      matches++;
      weight += needles.length - index;
    }
    if (!best || matches > best.matches || (matches === best.matches && weight > best.weight)) {
      best = { startOffset, endOffset, matches, weight };
    }
  }
  return best;
}

export async function retrieveEvidence(
  input: ExplanationRequest, parentSignal: AbortSignal, deps: RetrievalDependencies = defaults,
  excerptBytes = MAX_EXCERPT_BYTES,
): Promise<RetrievalResult> {
  const now = performance.now();
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(RETRIEVAL_MS)]);
  const searchSignal = AbortSignal.any([signal, AbortSignal.timeout(SEARCH_PHASE_MS)]);
  const expired = () => signal.aborted || performance.now() - now >= RETRIEVAL_MS;
  const searchExpired = () => searchSignal.aborted || performance.now() - now >= SEARCH_PHASE_MS;
  function ensureActive() {
    if (expired()) throw new Error("Explanation retrieval expired.");
  }
  try {
    ensureActive();
    const pinned = await deps.scope(input, signal);
    ensureActive();
    if (!pinned) return { kind: "not_found" };
    const { scope } = pinned;
    if (scope.repositoryId !== input.repositoryId || scope.snapshotId !== input.snapshotId ||
        scope.analysisRunId !== input.analysisRunId) return { kind: "unavailable" };

    const localTerms = rankedQuestionTerms(input.question, 8);
    const terms = localTerms.slice(0, MAX_TERMS).map(term => term.text);
    const modes: Search["mode"][] = input.analysisRunId ? ["path", "symbol", "source"] : ["path", "source"];
    const candidates = new Map<string, Candidate>();
    if (input.focusFileId) candidates.set(input.focusFileId, {
      fileId: input.focusFileId, path: null, focus: true, hits: [],
    });
    const progress = { truncated: false, searches: 0, filesRead: 0 };
    let screenedFiles = 0;
    searchTerms: for (const [termIndex, term] of terms.entries()) {
      for (const mode of modes) {
        if (searchExpired()) { progress.truncated = true; break searchTerms; }
        const query = searchQuery(input, mode, term);
        if (!query) continue;
        progress.searches++;
        const response = await deps.search(query, searchSignal);
        // Search can return early on its own deadline or abort while it still
        // owns SQL cleanup. Never start another operation after that outcome.
        if (searchExpired()) return { kind: "unavailable" };
        if (response.status === 404) return { kind: "not_found" };
        if (response.status === 429 && [...candidates.values()].some((candidate) => candidate.hits.length > 0)) {
          progress.truncated = true;
          break searchTerms;
        }
        if (!response.ok) return { kind: "unavailable" };
        // This response is produced in-process by Search, which caps its body at 128 KiB.
        const page = await readSearchPage(response, query, scope, termIndex);
        if (searchExpired()) return { kind: "unavailable" };
        for (const hit of page.hits) addHit(candidates, hit);
        progress.truncated ||= page.truncated;
      }
    }
    ensureActive();

    const ranked = [...candidates.values()].sort((a, b) => candidateScore(b) - candidateScore(a) ||
      compareText(a.path ?? "", b.path ?? "") || compareText(a.fileId, b.fileId));
    progress.truncated ||= ranked.length > MAX_FILES;
    const evidence: EvidenceDraft[] = [];
    const localRank = new Map<EvidenceDraft, number>();
    let dependencyFileUsed = false;
    for (const candidate of ranked.slice(0, MAX_FILES)) {
      ensureActive();
      if (evidence.length >= MAX_EXCERPTS) {
        progress.truncated = true;
        break;
      }
      if (candidate.path && SENSITIVE_PATH.test(candidate.path)) { screenedFiles++; progress.truncated = true; continue; }
      progress.filesRead++;
      const result = await deps.file(scope, candidate.fileId, signal);
      ensureActive();
      if (result.kind !== "found") { progress.truncated = true; continue; }
      const { repositoryId, snapshot, file } = result.value;
      if (repositoryId !== scope.repositoryId || snapshot.id !== scope.snapshotId || snapshot.commitSha !== scope.commitSha ||
          file.id !== candidate.fileId || !isSafeRelativePosixPath(file.path) ||
          (candidate.path !== null && file.path !== candidate.path)) return { kind: "unavailable" };
      if (!file.content || file.content.length > MAX_STORED_CONTENT_BYTES || /\p{Cs}/u.test(file.content) ||
          file.sizeBytes !== Buffer.byteLength(file.content)) {
        progress.truncated = true;
        continue;
      }
      if (SENSITIVE_PATH.test(file.path)) {
        screenedFiles++;
        progress.truncated = true;
        continue;
      }
      const inspected = inspectRepositoryFileBytes(Buffer.from(file.content), MAX_STORED_CONTENT_BYTES);
      if (inspected.kind !== "accepted") {
        if (inspected.reason === "secret_content") screenedFiles++;
        progress.truncated = true;
        continue;
      }
      const { content } = file;
      const firstFileExcerpt = evidence.length;

      function append(kind: EvidenceDraft["kind"], start: number, end: number) {
        if (!validRange(content, start, end)) { progress.truncated = true; return; }
        const range = sourceWindow(content, start, end, excerptBytes);
        if (!validRange(content, range.startOffset, range.endOffset)) { progress.truncated = true; return; }
        if (range.endOffset < end) {
          progress.truncated = true;
          if (kind === "source" || kind === "dependency") return;
        }
        addRange(kind, range.startOffset, range.endOffset);
      }

      function addRange(kind: EvidenceDraft["kind"], startOffset: number, endOffset: number, priority = 0) {
        if (!validRange(content, startOffset, endOffset)) return;
        if (evidence.some((prior) => prior.fileId === file.id && prior.startOffset < endOffset &&
            startOffset < prior.endOffset)) return;
        if (evidence.length >= MAX_EXCERPTS) { progress.truncated = true; return; }
        const draft: EvidenceDraft = {
          repositoryId: scope.repositoryId, snapshotId: scope.snapshotId, fileId: file.id, path: file.path,
          analysisRunId: kind === "symbol" || kind === "dependency" ? scope.analysisRunId : null,
          kind, content, startOffset, endOffset,
        };
        evidence.push(draft);
        if (priority > 0) localRank.set(draft, priority);
      }

      if (candidate.focus || candidate.hits.some(hit => hit.mode === "source")) {
        const passage = localPassage(content, localTerms, excerptBytes);
        if (passage && (passage.matches >= 2 || (candidate.focus && passage.matches >= 1))) {
          addRange("source", passage.startOffset, passage.endOffset, passage.matches);
        }
      }

      for (const hit of candidate.hits.slice().sort((a, b) => hitScore(b) - hitScore(a))) {
        if (!hit.range) continue;
        const { startOffset, endOffset } = hit.range;
        if (!validRange(content, startOffset, endOffset) ||
            (hit.mode === "source" && content.slice(startOffset, endOffset) !== hit.term)) {
          progress.truncated = true;
          continue;
        }
        append(hit.mode, startOffset, endOffset);
      }
      if (evidence.length === firstFileExcerpt && candidate.focus && localTerms.length === 0) {
        const declaration = content.search(/^[ \t]*(?:(?:export|default|pub|async)[ \t]+)*(?:function|class|def|fn|struct|impl)\b/m);
        const start = declaration < 0 ? content.search(/\S/u) : declaration;
        if (start >= 0) {
          const window = sourceWindow(content, start, nextBoundary(content, start), excerptBytes, 12);
          addRange("path", window.startOffset, window.endOffset);
        }
      } else if (evidence.length === firstFileExcerpt && candidate.hits.some(hit => hit.mode === "path")) {
        const start = content.search(/\S/u);
        if (start >= 0) append("path", start, nextBoundary(content, start));
      }

      if (!dependencyFileUsed && scope.analysisRunId && evidence.length > firstFileExcerpt &&
          evidence.length < MAX_EXCERPTS && !expired()) {
        dependencyFileUsed = true;
        const anchor = evidence[firstFileExcerpt].startOffset;
        try {
          const refs = await deps.references(scope, file.id, anchor, signal);
          progress.truncated ||= refs.truncated;
          ensureActive();
          for (const ref of refs.ranges.slice(0, 2)) {
            if (ref.fileId !== file.id || ref.path !== file.path || Math.abs(ref.startOffset - anchor) > 1024) {
              progress.truncated = true;
              continue;
            }
            append("dependency", ref.startOffset, ref.endOffset);
          }
        } catch { progress.truncated = true; }
      }
    }
    if (expired() || (!evidence.length && searchExpired() && progress.truncated)) {
      return { kind: "unavailable" };
    }
    evidence.sort((a, b) => Number(b.fileId === input.focusFileId) - Number(a.fileId === input.focusFileId) ||
      (localRank.get(b) ?? 0) - (localRank.get(a) ?? 0));
    return { kind: "ok", scope, coverage: { ...pinned.coverage, retrieval: progress }, evidence, screenedFiles };
  } catch {
    return { kind: "unavailable" };
  }
}
