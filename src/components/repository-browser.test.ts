import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RepositoryBrowser } from "./repository-browser";

describe("RepositoryBrowser headings", () => {
  it("keeps one page-level heading on the full repository page", () => {
    const markup = renderToStaticMarkup(createElement(RepositoryBrowser));
    expect(markup).toContain("Repository results");
    expect(markup).not.toContain(">Repositories</h2>");
  });

  it("labels the compact homepage list as recent repositories", () => {
    const markup = renderToStaticMarkup(createElement(RepositoryBrowser, { compact: true }));
    expect(markup).toContain("Recent repositories");
  });
});
