import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { SourceCodeViewer } from "./source-code-viewer";
import { SyntaxHighlightedCode } from "./syntax-highlighted-code";
import { MAX_NUMBERED_SOURCE_LINES, type FileNode } from "../lib/client/file-explorer";

const selectedFile: FileNode = {
  type: "file", fileId: "123e4567-e89b-42d3-a456-426614174003", name: "index.ts", path: "src/index.ts",
  extension: ".ts", fileType: "source", language: "TypeScript", sizeBytes: 4, isEntryPoint: true,
};

describe("source code viewer", () => {
  it("keeps page scroll chaining for short content and bounded internal scrolling for long content", () => {
    const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
    const highlighted = renderToStaticMarkup(createElement(SourceCodeViewer, {
      file: selectedFile, phase: "ready", content: "const x = 1;", error: null, onRetry: () => undefined,
    }));
    const plain = renderToStaticMarkup(createElement(SourceCodeViewer, {
      file: { ...selectedFile, language: null }, phase: "ready", content: "plain text", error: null, onRetry: () => undefined,
    }));

    expect(highlighted).toContain("class=\"source-code-scroll\"");
    expect(plain).toContain("class=\"source-code-scroll\"");
    expect(css).toMatch(/\.explorer-workspace\s*\{[^}]*overflow:\s*clip;/);
    expect(css).toMatch(/\.source-code-scroll\s*\{[^}]*max-height:\s*72vh;[^}]*overflow:\s*auto;[^}]*overscroll-behavior-y:\s*auto;/);
    expect(css).toMatch(/\.source-code-scroll\s*\{[^}]*overflow:\s*auto;/);
    expect(css).not.toMatch(/\.source-code-scroll\s*\{[^}]*overscroll-behavior:\s*contain/);
  });

  it("renders source and hostile markup as escaped text with line numbers and metadata", () => {
    const hostile = "<script>alert('no')</script>\n  const café = 1;";
    const highlighted = renderToStaticMarkup(createElement(SyntaxHighlightedCode, { code: hostile, language: "HTML" }));
    expect(highlighted).not.toContain("<script>");
    expect(highlighted).toContain("&lt;");
    expect(highlighted).toContain("script");
    expect(highlighted).toContain("line-number");

    const viewer = renderToStaticMarkup(createElement(SourceCodeViewer, {
      file: { ...selectedFile, sizeBytes: new TextEncoder().encode(hostile).length },
      phase: "ready", content: hostile, error: null, onRetry: () => undefined,
    }));
    expect(viewer).toContain("src");
    expect(viewer).toContain("index.ts");
    expect(viewer).toContain("Likely entry point");
    expect(viewer).toContain("&lt;");
    expect(viewer).toContain("script");
    expect(viewer).not.toContain("<script>");
    expect(viewer).toContain("aria-label=\"Read-only source code; scroll horizontally to view long lines\"");
  });

  it("preserves empty source and shows a read-only empty-file state", () => {
    const viewer = renderToStaticMarkup(createElement(SourceCodeViewer, {
      file: { ...selectedFile, sizeBytes: 0 }, phase: "ready", content: "", error: null, onRetry: () => undefined,
    }));
    expect(viewer).toContain("This file is empty.");
    expect(viewer).toContain("line-number");
    expect(viewer).toContain("Copy source");
  });

  it("shows safe loading and error states and uses plain-text fallback for unsupported languages", () => {
    const loading = renderToStaticMarkup(createElement(SourceCodeViewer, {
      file: selectedFile, phase: "loading", content: null, error: null, onRetry: () => undefined,
    }));
    expect(loading).toContain("Loading file content");
    const failed = renderToStaticMarkup(createElement(SourceCodeViewer, {
      file: selectedFile, phase: "error", content: null, error: "Content unavailable.", onRetry: () => undefined,
    }));
    expect(failed).toContain("Content unavailable.");
    const fallback = renderToStaticMarkup(createElement(SyntaxHighlightedCode, { code: "plain <text>", language: "unknown" }));
    expect(fallback).toContain("plain &lt;text&gt;");
    expect(fallback).not.toContain("<text>");
  });

  it("keeps UTF-16 evidence visible without line rows in a very long file", () => {
    const prefix = "line\r\n".repeat(MAX_NUMBERED_SOURCE_LINES) + "😀";
    const content = prefix + "<evidence>\r\n";
    const viewer = renderToStaticMarkup(createElement(SourceCodeViewer, {
      file: selectedFile, phase: "ready", content, error: null, onRetry: () => undefined,
      highlightRange: { start: prefix.length, end: prefix.length + "<evidence>".length },
    }));

    expect(viewer).toContain("Line numbers are hidden");
    expect(viewer).toContain('class="source-plain-large"');
    expect(viewer).not.toContain('class="source-line"');
    expect(viewer).toContain('<mark class="symbol-range-highlight">&lt;evidence&gt;</mark>');
  });
});
