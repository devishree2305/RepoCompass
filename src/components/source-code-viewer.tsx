"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  copySourceText,
  MAX_HIGHLIGHTED_SOURCE_BYTES,
  MAX_NUMBERED_SOURCE_LINES,
  type FileNode,
} from "../lib/client/file-explorer";
import { SyntaxHighlightedCode } from "./syntax-highlighted-code";
import { sourceLineBreak } from "../lib/client/source-highlight";

export function SourceCodeViewer({ file, phase, content, error, onRetry, highlightRange = null, revealKey }: {
  file: FileNode;
  phase: "idle" | "loading" | "ready" | "error";
  content: string | null;
  error: string | null;
  onRetry(): void;
  revealKey?: string;
  highlightRange?: { start: number; end: number } | null;
}) {
  const title = useId();
  const [copyMessage, setCopyMessage] = useState("");
  const viewerRef = useRef<HTMLElement | null>(null);
  const pathSegments = file.path.split("/");
  const lineCount = content === null ? 0 : Math.max(1, content.split(sourceLineBreak).length);
  const contentBytes = content === null ? 0 : new TextEncoder().encode(content).length;
  const canHighlight = file.language !== null && content !== null &&
    contentBytes <= MAX_HIGHLIGHTED_SOURCE_BYTES && lineCount <= MAX_NUMBERED_SOURCE_LINES;
  const longFile = content !== null && lineCount > MAX_NUMBERED_SOURCE_LINES;
  useEffect(() => {
    if (!highlightRange || revealKey === "hidden") return;
    const mark = viewerRef.current?.querySelector(".symbol-range-highlight");
    mark?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [highlightRange, content, revealKey]);

  async function copySource() {
    if (content === null) return;
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyMessage("Copy is unavailable in this browser context.");
      return;
    }
    const copied = await copySourceText(content, navigator.clipboard);
    setCopyMessage(copied ? "Source copied to clipboard." : "Could not copy source. Select and copy the text instead.");
  }

  return <article ref={viewerRef} className="source-viewer" aria-labelledby={title}>
    <header className="source-viewer-header">
      <div className="source-file-heading">
        <nav className="file-breadcrumbs" aria-label="File path">
          <ol>{pathSegments.map((segment, index) => <li key={`${index}:${segment}`}>
            {index > 0 && <span className="breadcrumb-separator" aria-hidden="true">/</span>}
            <span>{segment}</span>
          </li>)}</ol>
        </nav>
        <h2 id={title}>{file.name}</h2>
      </div>
      <button className="button button-secondary copy-source-button" type="button" onClick={() => void copySource()} disabled={content === null}>
        <span aria-hidden="true">▢</span> Copy source
      </button>
    </header>

    <dl className="file-metadata">
      <div><dt>Language</dt><dd>{file.language ?? "Unknown"}</dd></div>
      <div><dt>Type</dt><dd>{file.fileType}</dd></div>
      <div><dt>Size</dt><dd>{formatBytes(file.sizeBytes)}</dd></div>
      <div><dt>Entry point</dt><dd>{file.isEntryPoint ? "Likely entry point" : "No"}</dd></div>
    </dl>
    <p className="copy-feedback" aria-live="polite" role={copyMessage ? "status" : undefined}>{copyMessage}</p>

    {phase === "loading" && <div className="source-state" role="status"><span className="spinner" aria-hidden="true" /> Loading file content…</div>}
    {phase === "error" && <div className="source-state source-error" role="alert"><p>{error ?? "File content is unavailable."}</p><button type="button" className="button button-secondary" onClick={onRetry}>Retry file</button></div>}
    {phase === "ready" && content !== null && <>
      {content === "" && <p className="empty-file-note" role="status">This file is empty.</p>}
      {!canHighlight && content !== "" && <p className="highlight-fallback-note" role="status">
        {longFile ? "Line numbers are hidden for this very long file." : file.language ? "Showing plain text to keep this file responsive." : "No syntax highlighter is available for this language; showing plain text."}
      </p>}
      <div className="source-code-scroll" role="region" tabIndex={0} aria-label="Read-only source code; scroll horizontally to view long lines">
        <SyntaxHighlightedCode key={file.fileId} code={content} language={canHighlight ? file.language : null} range={highlightRange} />
      </div>
    </>}
  </article>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(bytes % 1_024 === 0 ? 0 : 1)} KiB`;
  return `${(bytes / 1_048_576).toFixed(1)} MiB`;
}
