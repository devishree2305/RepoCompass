import { describe, expect, it } from "vitest";
import {
  MAX_REPOSITORY_REF_LENGTH,
  parseRepositoryRef,
  parseRepositoryUrl,
  RepositoryUrlError,
} from "./repository-url";

describe("parseRepositoryUrl", () => {
  it.each([
    ["https://github.com/facebook/react", "facebook", "react"],
    ["https://github.com/facebook/react.git", "facebook", "react"],
    ["https://github.com/facebook/react.git/", "facebook", "react"],
  ])("parses %s", (input, owner, repository) => {
    expect(parseRepositoryUrl(input)).toEqual({
      owner,
      repository,
      canonicalFullName: `${owner}/${repository}`.toLowerCase(),
    });
  });

  it("preserves API casing while normalizing the canonical full name", () => {
    expect(parseRepositoryUrl("https://github.com/Facebook/React")).toEqual({
      owner: "Facebook",
      repository: "React",
      canonicalFullName: "facebook/react",
    });
  });

  it.each([
    "http://github.com/facebook/react",
    "https://gitlab.com/facebook/react",
    "https://github.com.evil.example/facebook/react",
    "https://github.com@evil.example/facebook/react",
    "https://user:password@github.com/facebook/react",
    "https://github.com:8443/facebook/react",
    "https://github.com:/facebook/react",
    "https://github.com/facebook/react?tab=readme",
    "https://github.com/facebook/react#readme",
    "https://github.com/facebook/react/tree/main",
    "https://github.com//react",
    "https://github.com/facebook/",
    "https://github.com/facebook/%72eact",
    "https://github.com/facebook/%ZZ",
    "https://github.com/facebook/../react",
    "https://github.com/facebook\\react",
    "not a URL",
    null,
    42,
  ])("rejects unsafe or malformed input: %s", (input) => {
    expect(() => parseRepositoryUrl(input)).toThrow(RepositoryUrlError);
  });

  it("rejects a repository URL that exceeds the input limit", () => {
    expect(() => parseRepositoryUrl(`https://github.com/${"a".repeat(2_050)}/repo`)).toThrow(
      RepositoryUrlError,
    );
  });
});

describe("parseRepositoryRef", () => {
  it("keeps refs separate and allows a bounded branch or tag name", () => {
    expect(parseRepositoryRef("release/v1.2")).toBe("release/v1.2");
    expect(parseRepositoryRef("feature/fix-parser")).toBe("feature/fix-parser");
    expect(parseRepositoryRef("a".repeat(40))).toBe("a".repeat(40));
    expect(parseRepositoryRef("b".repeat(64))).toBe("b".repeat(64));
    expect(parseRepositoryRef(undefined)).toBeNull();
    expect(parseRepositoryRef(null)).toBeNull();
  });

  it.each([
    "",
    " main",
    "main ",
    "main\n",
    "../main",
    "release..candidate",
    "/main",
    "main/",
    "feature//nested",
    "feature/.hidden",
    "feature/secret.lock",
    "name@{revision}",
    "name~1",
    "name^1",
    "name?query",
    "name\\nested",
    "a".repeat(MAX_REPOSITORY_REF_LENGTH + 1),
    12,
    {},
  ])(
    "rejects invalid refs: %s",
    (ref) => {
      expect(() => parseRepositoryRef(ref)).toThrow(RepositoryUrlError);
    },
  );
});
