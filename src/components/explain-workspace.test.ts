import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExplainWorkspace } from "./explain-workspace";

describe("Explain workspace", () => {
  it("renders accessible question, consent and responsive panels without requests", () => {
    const html = renderToStaticMarkup(createElement(ExplainWorkspace, {
      scope: { repositoryId: "repo", snapshotId: "snapshot", analysisRunId: null },
      selectedFile: null,
      commitSha: "abcdef",
      active: true,
      readFile: async () => { throw new Error("Unexpected read"); },
    }));
    expect(html).toContain("Explain this repository");
    expect(html).toContain("consent to sending");
    expect(html).toContain('aria-label="Explanation panels"');
    expect(html).toContain("abcdef");
    expect(html).toContain("Select a citation");
  });
});
