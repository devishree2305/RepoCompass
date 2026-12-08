import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CopyCommitSha } from "./copy-commit-sha";

describe("CopyCommitSha", () => {
  it("keeps the full SHA available and exposes a descriptive keyboard button", () => {
    const sha = "abcdef0123456789";
    const markup = renderToStaticMarkup(createElement(CopyCommitSha, { sha, label: "resolved commit", display: sha.slice(0, 12) }));
    expect(markup).toContain(`title="${sha}"`);
    expect(markup).toContain(`aria-label="Copy resolved commit ${sha}"`);
    expect(markup).toContain("abcdef012345");
    expect(markup).toContain('role="status"');
  });
});
