"use client";

import { useEffect, useRef, useState } from "react";
import type { ExplorerApiResult, FileContent, FileNode, PinnedFile } from "../lib/client/file-explorer";
import { askRepository, validQuestion, type ExplainScope } from "../lib/client/repository-explanations";
import type { Citation, ExplanationResult } from "../lib/explanations/contracts";
import { SourceCodeViewer } from "./source-code-viewer";

type Reader = (pin: PinnedFile, signal: AbortSignal) => Promise<ExplorerApiResult<FileContent>>;
type Props = {
  scope: ExplainScope;
  selectedFile: FileNode | null;
  commitSha: string | null;
  active: boolean;
  readFile: Reader;
};

export function ExplainWorkspace(props: Props) {
  const { repositoryId, snapshotId, analysisRunId } = props.scope;
  return <ExplainSession key={JSON.stringify([repositoryId, snapshotId, analysisRunId])} {...props} />;
}

const suggestions = [
  "How is this repository organized?",
  "How does the main entry point work?",
  "What are the responsibilities of the selected file?",
];

function ExplainSession({ scope, selectedFile, commitSha, active, readFile }: Props) {
  const [question, setQuestion] = useState("");
  const [focus, setFocus] = useState(false);
  const [consent, setConsent] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState<ExplanationResult | null>(null);
  const [citation, setCitation] = useState<Citation | null>(null);
  const [preview, setPreview] = useState<FileContent | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [pane, setPane] = useState<"answer" | "source">("answer");
  const request = useRef<AbortController | null>(null);
  const sourceRequest = useRef<AbortController | null>(null);
  const source = useRef<HTMLElement>(null);
  const answerPanel = useRef<HTMLElement>(null);
  const lastButton = useRef<HTMLButtonElement | null>(null);
  const savedScroll = useRef(0);
  const focusTarget = useRef<"answer" | "source" | null>(null);
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);
  useEffect(() => {
    if (!citation) return;
    const ctrl = new AbortController();
    sourceRequest.current = ctrl;
    void readFile({ repositoryId: scope.repositoryId, snapshotId: scope.snapshotId!, fileId: citation.fileId, path: citation.path }, ctrl.signal).then(result => {
      if (ctrl.signal.aborted) return;
      if (!result.ok) { setPreviewError(result.message); return; }
      const file = result.value;
      const { startOffset, endOffset } = citation.range;
      if (file.repositoryId !== scope.repositoryId || file.snapshot.id !== scope.snapshotId ||
          file.file.fileId !== citation.fileId || file.file.path !== citation.path ||
          endOffset > file.file.content.length || file.file.content.slice(startOffset, endOffset) !== citation.excerpt) {
        setPreviewError("The source location could not be verified.");
        return;
      }
      setPreview(file);
    }).catch(() => { if (!ctrl.signal.aborted) setPreviewError("Source could not be loaded."); });
    return () => {
      ctrl.abort();
      if (sourceRequest.current === ctrl) sourceRequest.current = null;
    };
  }, [citation, scope.repositoryId, scope.snapshotId, readFile, attempt]);
  useEffect(() => {
    if (!active || focusTarget.current !== pane) return;
    focusTarget.current = null;
    if (!window.matchMedia("(max-width: 760px)").matches) return;
    if (pane === "source") source.current?.focus();
    else {
      window.scrollTo({ top: savedScroll.current, behavior: "instant" });
      (lastButton.current?.isConnected ? lastButton.current : answerPanel.current)?.focus({ preventScroll: true });
    }
  }, [active, pane]);

  async function ask() {
    if (request.current || !scope.snapshotId || !validQuestion(question) || (focus && !selectedFile)) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    sourceRequest.current?.abort();
    lastButton.current = null;
    focusTarget.current = null;
    setPending(true); setError(""); setAnswer(null); setCitation(null); setPreview(null); setPreviewError(""); setPane("answer");
    const result = await askRepository({
      repositoryId: scope.repositoryId, snapshotId: scope.snapshotId, analysisRunId: scope.analysisRunId,
      question, ...(focus && selectedFile ? { focusFileId: selectedFile.fileId } : {}), ...(consent ? { groqConsent: true } : {}),
    }, ctrl.signal);
    if (request.current !== ctrl) return;
    request.current = null;
    setPending(false);
    if (result.ok) setAnswer(result.value);
    else if (result.error.code !== "aborted") setError(result.error.message);
  }
  function cancel() {
    request.current?.abort(); request.current = null; setPending(false); setError("Request cancelled.");
  }
  function openCitation(item: Citation, button: HTMLButtonElement) {
    lastButton.current = button;
    setCitation(item);
    reloadSource();
    showSource();
  }
  function reloadSource() {
    sourceRequest.current?.abort();
    setPreview(null);
    setPreviewError("");
    setAttempt(value => value + 1);
  }
  function showSource() {
    if (pane !== "answer") return;
    savedScroll.current = window.scrollY;
    focusTarget.current = "source";
    setPane("source");
  }
  function showAnswer() { focusTarget.current = "answer"; setPane("answer"); }

  return <section className="explain-workspace" data-pane={pane} aria-label="Repository explanations">
    <div className="explain-mobile-switch" role="group" aria-label="Explanation panels">
      <button type="button" aria-pressed={pane === "answer"} onClick={showAnswer}>Answer</button>
      <button type="button" aria-pressed={pane === "source"} onClick={showSource}>Source</button>
    </div>
    <section className="explain-answer" ref={answerPanel} tabIndex={-1}>
      <header><h2>Explain this repository</h2>
        <p>Snapshot {commitSha?.slice(0, 12) ?? scope.snapshotId ?? "unavailable"}{scope.analysisRunId ? " · Published analysis " + scope.analysisRunId.slice(0, 8) : " · No published analysis selected"}</p>
      </header>
      <form onSubmit={event => { event.preventDefault(); void ask(); }}>
        <label>Question<textarea value={question} onChange={event => setQuestion(event.target.value)} maxLength={1600} rows={4} placeholder="Ask about this codebase…" /></label>
        <div className="explain-suggestions" aria-label="Suggested questions">{suggestions.map(text =>
          <button key={text} type="button" className="text-button" disabled={pending} onClick={() => setQuestion(text)}>{text}</button>)}</div>
        <label><input type="checkbox" checked={focus} disabled={!selectedFile || pending} onChange={event => setFocus(event.target.checked)} /> Focus on selected file{selectedFile ? ` · ${selectedFile.path}` : ""}</label>
        <label><input type="checkbox" checked={consent} disabled={pending} onChange={event => setConsent(event.target.checked)} /> I consent to sending this question and selected repository excerpts to Groq for processing. Use only public repositories you are authorized to process and omit credentials.</label>
        <div className="explain-actions">
          <button type="submit" className="button button-primary" disabled={pending || !scope.snapshotId || !validQuestion(question) || (focus && !selectedFile)}>Ask</button>
          {pending && <button type="button" className="button button-secondary" onClick={cancel}>Cancel</button>}
        </div>
      </form>
      {pending && <p role="status">Retrieving evidence and preparing explanation…</p>}
      {error && <div role="alert"><p>{error}</p>{!pending && <button type="button" className="text-button" onClick={() => void ask()}>Retry</button>}</div>}
      {answer && <div className="explain-output">
        <p>AI explanations may be inaccurate. Source locations are verified, but claims may still be incorrect.</p>
        <p>Indexed files: {answer.coverage.indexedFiles} · Stored text: {answer.coverage.storedTextFiles}</p>
        <p>Retrieval: {answer.coverage.retrieval.filesRead} files read, {answer.coverage.retrieval.searches} searches{answer.coverage.retrieval.truncated ? " · Limited results" : ""}</p>
        <p>Analysis: {answer.coverage.analysis ? `${answer.coverage.analysis.status} · ${answer.coverage.analysis.analyzedFiles}/${answer.coverage.analysis.eligibleFiles} files` : "Unavailable"}</p>
        {answer.status === "insufficient_evidence" ? <p role="status">Insufficient evidence to answer this question. Try a more specific question.</p> : <>
          <p className="explain-generation">{answer.generation === "fixture" ? "Development fixture" : "Generated by Groq"}</p>
          {answer.sections.map((section, index) => <section key={index}>
            <p className="explain-text">{section.text}</p>
            <div className="explain-citations">{section.evidenceIds.map(id => {
              const item = answer.citations.find(c => c.id === id);
              return item && <button key={id} type="button" className="text-button" onClick={event => openCitation(item, event.currentTarget)}>{item.path}:{item.range.startLine}–{item.range.endLine}</button>;
            })}</div>
          </section>)}
        </>}
      </div>}
    </section>
    <section className="explain-source source-panel" ref={source} tabIndex={-1} aria-label="Explanation source evidence">
      <button type="button" className="button button-secondary explain-back" onClick={showAnswer}>Back to answer</button>
      {!citation ? <p>Select a citation to inspect its source.</p> : previewError ? <p role="alert">{previewError} <button type="button" onClick={reloadSource}>Retry</button></p> :
        preview ? <SourceCodeViewer file={preview.file} phase="ready" content={preview.file.content} error={null} onRetry={() => {}} highlightRange={{ start: citation.range.startOffset, end: citation.range.endOffset }} revealKey={active && pane === "source" ? citation.id : "hidden"} /> :
          <p role="status">Loading source evidence…</p>}
    </section>
  </section>;
}
