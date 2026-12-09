import { describe, expect, it } from "vitest";
import { SnapshotModuleResolver } from "./module-resolver";
import type { SyntacticModuleReference } from "./types";

function ref(specifier: string | null, kind: SyntacticModuleReference["kind"] = "import"): SyntacticModuleReference {
  return { kind, specifier, specifierTruncated: false, typeOnly: false, bindings: [], range: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 1, line: 1, column: 2 } } };
}

describe("snapshot-local module resolution", () => {
  it("uses exact explicit files before bounded JavaScript-to-TypeScript mappings", () => {
    const resolver = new SnapshotModuleResolver(["src/app.ts", "src/value.js", "src/value.ts", "src/value.tsx"]);
    expect(resolver.resolve("src/app.ts", ref("./value.js"))).toMatchObject({ status: "internal", targetPath: "src/value.js" });
    const mapped = new SnapshotModuleResolver(["src/app.ts", "src/value.ts", "src/value.tsx"]);
    expect(mapped.resolve("src/app.ts", ref("./value.js"))).toMatchObject({ status: "ambiguous", candidates: ["src/value.ts", "src/value.tsx"] });
  });

  it("resolves extensionless files before directory indexes and reports same-tier ambiguity", () => {
    const resolver = new SnapshotModuleResolver([
      "src/app.ts", "src/thing.js", "src/thing.ts", "src/widgets/index.tsx", "src/widgets/index.js",
    ]);
    expect(resolver.resolve("src/app.ts", ref("./thing"))).toMatchObject({ status: "ambiguous", candidates: ["src/thing.js", "src/thing.ts"] });
    expect(resolver.resolve("src/app.ts", ref("./widgets"))).toMatchObject({ status: "ambiguous", candidates: ["src/widgets/index.js", "src/widgets/index.tsx"] });
    expect(new SnapshotModuleResolver(["src/app.ts", "src/only/index.tsx"]).resolve("src/app.ts", ref("./only")))
      .toMatchObject({ status: "internal", targetPath: "src/only/index.tsx" });
  });

  it("normalizes relative POSIX paths but never escapes the repository root", () => {
    const resolver = new SnapshotModuleResolver(["src/index.ts", "shared/value.ts"]);
    expect(resolver.resolve("src/index.ts", ref("../shared/./value"))).toMatchObject({ status: "internal", targetPath: "shared/value.ts" });
    expect(resolver.resolve("src/index.ts", ref("../../../outside"))).toMatchObject({ status: "unsupported", reason: "root_escape" });
  });

  it.each(["/etc/passwd", "C:/repo/file.ts", "./dir\\file", "./bad\u0000path", "https://example.test/x", "file:///tmp/a", "./double//slash"])(
    "rejects unsafe or URL-like specifier %s",
    (specifier) => expect(new SnapshotModuleResolver(["src/index.ts"]).resolve("src/index.ts", ref(specifier))).toMatchObject({ status: "unsupported" }),
  );

  it("keeps matching case-sensitive and confines targets to the supplied snapshot", () => {
    const resolver = new SnapshotModuleResolver(["src/index.ts", "src/Upper.ts"]);
    expect(resolver.resolve("src/index.ts", ref("./upper"))).toMatchObject({ status: "unresolved" });
    expect(resolver.resolve("src/index.ts", ref("./outside"))).toMatchObject({ status: "unresolved" });
  });

  it("classifies built-ins and bare package names without resolving package files", () => {
    const resolver = new SnapshotModuleResolver(["src/index.ts", "node_modules/pkg/index.ts"]);
    expect(resolver.resolve("src/index.ts", ref("node:fs"))).toMatchObject({ status: "external", externalKind: "node_builtin" });
    expect(resolver.resolve("src/index.ts", ref("fs/promises"))).toMatchObject({ status: "external", externalKind: "node_builtin" });
    expect(resolver.resolve("src/index.ts", ref("react"))).toMatchObject({ status: "external", externalKind: "bare_package" });
  });

  it("marks local exports and nonliteral imports without guessing targets", () => {
    const resolver = new SnapshotModuleResolver(["src/index.ts"]);
    expect(resolver.resolve("src/index.ts", ref(null, "local-export"))).toMatchObject({ status: "local" });
    expect(resolver.resolve("src/index.ts", ref(null, "local-alias"))).toMatchObject({ status: "local" });
    expect(resolver.resolve("src/index.ts", ref(null, "computed-import"))).toMatchObject({ status: "unsupported", reason: "nonliteral" });
  });

  it("rejects malformed and duplicate snapshot manifests", () => {
    expect(() => new SnapshotModuleResolver(["../outside.ts"])).toThrow(RangeError);
    expect(() => new SnapshotModuleResolver(["src/file.ts", "src/file.ts"])).toThrow(RangeError);
  });
});
