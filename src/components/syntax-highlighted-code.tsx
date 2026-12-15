"use client";

import { Component, type ReactNode } from "react";
import { Highlight, themes } from "prism-react-renderer";
import { MAX_HIGHLIGHTED_SOURCE_BYTES, MAX_NUMBERED_SOURCE_LINES } from "../lib/client/file-explorer";
import { sourceLineBreak, splitSourceLines, splitSourceRange, type SourceHighlightSegment } from "../lib/client/source-highlight";

const PRISM_LANGUAGE: Record<string, string> = {
  javascript: "jsx", js: "jsx", jsx: "jsx", typescript: "tsx", ts: "tsx", tsx: "tsx",
  json: "json", jsonc: "json", css: "css", scss: "css", html: "markup", xml: "markup", svg: "markup",
  markdown: "markdown", md: "markdown", yaml: "yaml", yml: "yaml", sql: "sql",
};

export function SyntaxHighlightedCode({ code, language, range = null }: {
  code: string; language: string | null; range?: { start: number; end: number } | null;
}) {
  const prismLanguage = language && PRISM_LANGUAGE[language.toLowerCase()];
  const lines = code.split(sourceLineBreak);
  const numbered = lines.length <= MAX_NUMBERED_SOURCE_LINES;
  const evidence = numbered && range ? splitSourceLines(code, range.start, range.end) : null;
  const fallback = numbered
    ? <pre className="source-code-plain" aria-label="Read-only source code"><code>{lines.map((line, index) =>
      <span className="source-line" key={index}>
        <span className="line-number" aria-hidden="true">{index + 1}</span>
        <span className="line-content">{line ? evidence ? renderSegments(evidence[index].segments) : line : "\u00a0"}</span>
      </span>)}</code></pre>
    : <pre className="source-plain-large"><code>{range ? renderSegments(splitSourceRange(code, range.start, range.end)) : code}</code></pre>;

  if (!prismLanguage || new TextEncoder().encode(code).length > MAX_HIGHLIGHTED_SOURCE_BYTES || !numbered) return fallback;

  return <HighlightErrorBoundary fallback={fallback}>
    <Highlight theme={themes.oneDark} code={lines.join("\n")} language={prismLanguage}>
      {({ className, style, tokens, getLineProps, getTokenProps }) =>
        <pre className={`source-code-highlighted ${className}`} style={style} aria-label="Read-only source code"><code>
          {tokens.map((line, lineIndex) => {
            const lineProps = getLineProps({ line });
            const segments = evidence?.[lineIndex]?.segments;
            const match = segments?.find((segment) => segment.highlighted);
            const start = segments?.[0]?.highlighted ? 0 : segments?.[0]?.text.length ?? 0;
            const end = start + (match?.text.length ?? 0);
            let offset = 0;
            return <span key={lineIndex} {...lineProps} className={`source-line ${lineProps.className}`}>
              <span className="line-number" aria-hidden="true">{lineIndex + 1}</span>
              <span className="line-content">{line.length ? line.map((token, tokenIndex) => {
                const tokenStart = offset;
                offset += token.content.length;
                const props = getTokenProps({ token });
                if (!match || start >= offset || end <= tokenStart) return <span key={tokenIndex} {...props} />;
                const pieces = splitSourceRange(token.content, Math.max(0, start - tokenStart), Math.min(end, offset) - tokenStart);
                return <span key={tokenIndex} {...props}>{renderSegments(pieces)}</span>;
              }) : "\u00a0"}</span>
            </span>;
          })}
        </code></pre>}
    </Highlight>
  </HighlightErrorBoundary>;
}

function renderSegments(segments: SourceHighlightSegment[]) {
  return segments.map((segment, index) => segment.highlighted
    ? <mark className="symbol-range-highlight" key={index}>{segment.text}</mark>
    : <span key={index}>{segment.text}</span>);
}

class HighlightErrorBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }
  componentDidCatch(): void { /* Do not log untrusted repository source or diagnostics. */ }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}
