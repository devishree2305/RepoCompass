"use client";

import { Component, type ReactNode } from "react";
import { Highlight, themes } from "prism-react-renderer";
import { MAX_HIGHLIGHTED_SOURCE_BYTES, MAX_NUMBERED_SOURCE_LINES } from "../lib/client/file-explorer";

const PRISM_LANGUAGE: Record<string, string> = {
  javascript: "jsx", js: "jsx", jsx: "jsx", typescript: "tsx", ts: "tsx", tsx: "tsx",
  json: "json", jsonc: "json", css: "css", scss: "css", html: "markup", xml: "markup", svg: "markup",
  markdown: "markdown", md: "markdown", yaml: "yaml", yml: "yaml", sql: "sql",
};

export function SyntaxHighlightedCode({ code, language }: { code: string; language: string }) {
  const prismLanguage = PRISM_LANGUAGE[language.toLowerCase()];
  const lineCount = Math.max(1, code.split("\n").length);
  if (!prismLanguage || new TextEncoder().encode(code).length > MAX_HIGHLIGHTED_SOURCE_BYTES || lineCount > MAX_NUMBERED_SOURCE_LINES) {
    return <PlainCode code={code} />;
  }

  return <HighlightErrorBoundary fallback={<PlainCode code={code} />}>
    <Highlight theme={themes.oneDark} code={code} language={prismLanguage}>
      {({ className, style, tokens, getLineProps, getTokenProps }) => <pre className={`source-code-highlighted ${className}`} style={style} aria-label="Read-only source code"><code>
        {tokens.map((line, lineIndex) => {
          const lineProps = getLineProps({ line });
          return <span key={lineIndex} {...lineProps} className={`source-line ${lineProps.className}`}>
            <span className="line-number" aria-hidden="true">{lineIndex + 1}</span>
            <span className="line-content">{line.length ? line.map((token, tokenIndex) => <span key={tokenIndex} {...getTokenProps({ token })} />) : "\u00a0"}</span>
          </span>;
        })}
      </code></pre>}
    </Highlight>
  </HighlightErrorBoundary>;
}

function PlainCode({ code }: { code: string }) {
  const lines = code.split("\n");
  if (lines.length > MAX_NUMBERED_SOURCE_LINES) return <pre className="source-plain-large"><code>{code}</code></pre>;
  return <pre className="source-code-plain" aria-label="Read-only source code"><code>{lines.map((line, index) => <span className="source-line" key={index}>
    <span className="line-number" aria-hidden="true">{index + 1}</span><span className="line-content">{line || "\u00a0"}</span>
  </span>)}</code></pre>;
}

class HighlightErrorBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }
  componentDidCatch(): void { /* Do not log untrusted repository source or diagnostics. */ }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}
