"use client";

import { useEffect, useRef, useState } from "react";
import {
  copySourceText,
  MAX_HIGHLIGHTED_SOURCE_BYTES,
  MAX_NUMBERED_SOURCE_LINES,
  type FileNode,
} from "../lib/client/file-explorer";
import { SyntaxHighlightedCode } from "./syntax-highlighted-code";
import { splitSourceLines } from "../lib/client/source-highlight";

export function SourceCodeViewer({ file, phase, content, error, onRetry, highlightRange = null }: {
  file: FileNode;
  phase: "idle" | "loading" | "ready" | "error";
  content: string | null;
  error: string | null;
  onRetry(): void;
  highlightRange?: { start: number; end: number } | null;
}) {
  const [copyMessage, setCopyMessage] = useState("");
  const viewerRef = useRef<HTMLElement | null>(null);
  const pathSegments = file.path.split("/");
  const lineCount = content === null ? 0 : Math.max(1, content.split("\n").length);
  const contentBytes = content === null ? 0 : new TextEncoder().encode(content).length;
  const canHighlight = file.language !== null && content !== null &&
    contentBytes <= MAX_HIGHLIGHTED_SOURCE_BYTES && lineCount <= MAX_NUMBERED_SOURCE_LINES;
  const longFile = content !== null && lineCount > MAX_NUMBERED_SOURCE_LINES;
  useEffect(() => {
    if (!highlightRange) return;
    const mark = viewerRef.current?.querySelector(".symbol-range-highlight");
    mark?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [highlightRange, content]);

  async function copySource() {
    if (content === null) return;
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyMessage("Copy is unavailable in this browser context.");
      return;
    }
    const copied = await copySourceText(content, navigator.clipboard);
    setCopyMessage(copied ? "Source copied to clipboard." : "Could not copy source. Select and copy the text instead.");
  }

  return <article ref={viewerRef} className="source-viewer" aria-labelledby="source-file-title">
    <header className="source-viewer-header">
      <div className="source-file-heading">
        <nav className="file-breadcrumbs" aria-label="File path">
          <ol>{pathSegments.map((segment, index) => <li key={`${index}:${segment}`}>
            {index > 0 && <span className="breadcrumb-separator" aria-hidden="true">/</span>}
            <span>{segment}</span>
          </li>)}</ol>
        </nav>
        <h2 id="source-file-title">{file.name}</h2>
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
        {highlightRange ? <HighlightedRangeCode key={`${file.fileId}:${highlightRange.start}:${highlightRange.end}`} content={content} range={highlightRange} /> : canHighlight ? <SyntaxHighlightedCode key={file.fileId} code={content} language={file.language!} /> :
          lineCount <= MAX_NUMBERED_SOURCE_LINES ? <PlainNumberedCode content={content} /> : <pre className="source-plain-large"><code>{content}</code></pre>}
      </div>
    </>}
  </article>;
}

function HighlightedRangeCode({ content, range }: { content: string; range: { start: number; end: number } }) {
  const lines = splitSourceLines(content, range.start, range.end);
  return <pre className="source-code-plain" aria-label="Read-only source code with selected symbol highlighted"><code>{lines.map(({ number, text, segments }) =>
    <span className="source-line" key={number}><span className="line-number" aria-hidden="true">{number}</span><span className="line-content">{segments.map((segment, index) => segment.highlighted ? <mark className="symbol-range-highlight" key={index}>{segment.text}</mark> : <span key={index}>{segment.text || (!text ? "\u00a0" : "")}</span>)}</span></span>
  )}</code></pre>;
}

function PlainNumberedCode({ content }: { content: string }) {
  const lines = content.split("\n");
  return <pre className="source-code-plain" aria-label="Read-only source code"><code>{lines.map((line, index) => <span className="source-line" key={index}>
    <span className="line-number" aria-hidden="true">{index + 1}</span><span className="line-content">{line || "\u00a0"}</span>
  </span>)}</code></pre>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(bytes % 1_024 === 0 ? 0 : 1)} KiB`;
  return `${(bytes / 1_048_576).toFixed(1)} MiB`;
}
