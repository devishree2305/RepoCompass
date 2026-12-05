import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { GitHubTreeEntry } from "../github/client";
import {
  DEFAULT_INDEXING_LIMITS,
  classifyRepositoryFile,
  inspectRepositoryFileBytes,
  isSafeRelativePosixPath,
  selectRepositoryFiles,
  type IndexingLimits,
} from "./file-selection";

const validSha = "a".repeat(40);

function blob(path: string, size = 10, overrides: Partial<GitHubTreeEntry> = {}): GitHubTreeEntry {
  return { path, mode: "100644", type: "blob", sha: validSha, size, ...overrides };
}

function testLimits(overrides: Partial<IndexingLimits> = {}): IndexingLimits {
  return { ...DEFAULT_INDEXING_LIMITS, ...overrides };
}

function asBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

describe("isSafeRelativePosixPath", () => {
  it.each(["src/index.ts", "README.md", ".gitignore", "packages/core/src/main.mjs"])(
    "accepts normalized relative path %s",
    (path) => expect(isSafeRelativePosixPath(path)).toBe(true),
  );

  it.each([
    "",
    "/etc/passwd",
    "../secret.ts",
    "src/../secret.ts",
    "src/./index.ts",
    "src//index.ts",
    "src\\index.ts",
    "C:/secret.ts",
    "src/\u0000file.ts",
    "a".repeat(1_025),
  ])("rejects unsafe path %s", (path) => expect(isSafeRelativePosixPath(path)).toBe(false));
});

describe("classifyRepositoryFile", () => {
  it.each([
    ["src/index.JS", ".js", "source", "JavaScript"],
    ["src/view.TSX", ".tsx", "source", "TypeScript"],
    ["README", null, "documentation", null],
    ["docs/guide.MD", ".md", "documentation", null],
    ["package.json", ".json", "config", null],
    [".gitignore", null, "config", null],
    ["NOTICE", null, "other", null],
  ])("classifies %s", (path, extension, fileType, language) => {
    expect(classifyRepositoryFile(path)).toEqual({ extension, fileType, language });
  });
});

describe("selectRepositoryFiles", () => {
  it("exposes the approved default resource limits", () => {
    expect(DEFAULT_INDEXING_LIMITS).toEqual({
      maxTreeEntries: 10_000,
      maxSelectedBlobs: 1_000,
      maxFileBytes: 256 * 1024,
      maxAggregateBytes: 20 * 1024 * 1024,
    });
  });

  it("selects regular source/config/docs blobs and sorts paths deterministically", () => {
    const result = selectRepositoryFiles([
      blob("src/z.ts", 12),
      blob("README.md", 20),
      blob("package.json", 30),
      blob("src/a.js", 8),
      { path: "src", mode: "040000", type: "tree", sha: validSha },
    ]);

    expect(result).toMatchObject({
      kind: "selected",
      selectedBytes: 70,
      exclusions: { directory: 1 },
      files: [
        { path: "README.md", fileType: "documentation", language: null },
        { path: "package.json", fileType: "config", language: null },
        { path: "src/a.js", fileType: "source", language: "JavaScript" },
        { path: "src/z.ts", fileType: "source", language: "TypeScript" },
      ],
    });
  });

  it("excludes unsafe paths, symlinks, submodules, and unsupported modes", () => {
    const result = selectRepositoryFiles([
      blob("../escape.ts"),
      blob("link.ts", 1, { mode: "120000" }),
      blob("nested/module", 0, { mode: "160000", type: "commit" }),
      blob("src/device", 0, { mode: "100640" }),
    ]);

    expect(result).toMatchObject({
      kind: "selected",
      files: [],
      exclusions: { unsafe_path: 1, symlink: 1, submodule: 1, unsupported_mode: 1 },
    });
  });

  it("excludes generated and dependency directories, generated files, binary extensions, and secrets", () => {
    const paths = [
      "node_modules/pkg/index.js",
      "dist/app.js",
      ".next/cache/data.json",
      "src/app.min.js",
      "src/app.js.map",
      "assets/logo.png",
      ".env.local",
      ".npmrc",
      "config/service-account.json",
      "keys/id_ed25519",
      "keys/signing.p12",
      "secrets/production.yaml",
    ];
    const result = selectRepositoryFiles(paths.map((path) => blob(path)));

    expect(result).toMatchObject({
      kind: "selected",
      files: [],
      exclusions: {
        generated_path: 3,
        generated_file: 2,
        binary_extension: 1,
        secret_path: 6,
      },
    });
  });

  it("excludes per-file oversize without turning it into a whole-job limit failure", () => {
    const result = selectRepositoryFiles(
      [blob("src/large.ts", 11), blob("src/small.ts", 10)],
      testLimits({ maxFileBytes: 10 }),
    );

    expect(result).toMatchObject({
      kind: "selected",
      selectedBytes: 10,
      files: [{ path: "src/small.ts" }],
      exclusions: { oversized_file: 1 },
    });
  });

  it("accepts the exact tree-entry, selected-file, per-file, and aggregate boundaries", () => {
    const entries = [blob("a.ts", 5), blob("b.ts", 5)];
    expect(
      selectRepositoryFiles(entries, testLimits({ maxTreeEntries: 2, maxSelectedBlobs: 2, maxFileBytes: 5, maxAggregateBytes: 10 })),
    ).toMatchObject({ kind: "selected", selectedBytes: 10, files: [{}, {}] });
  });

  it.each([
    ["tree_entry_limit", 2, { maxTreeEntries: 1 }],
    ["selected_blob_limit", 2, { maxSelectedBlobs: 1 }],
    ["aggregate_size_limit", 11, { maxAggregateBytes: 10 }],
  ] as const)("returns a job-level %s failure at the configured boundary", (reason, observed, overrides) => {
    const result = selectRepositoryFiles([blob("a.ts", 6), blob("b.ts", 5)], testLimits(overrides));
    expect(result).toMatchObject({ kind: "job_failure", reason, observed });
  });

  it("rejects malformed blob metadata and duplicate paths as job failures", () => {
    expect(selectRepositoryFiles([blob("bad.ts", 1, { size: undefined })])).toMatchObject({
      kind: "job_failure",
      reason: "invalid_tree",
    });
    expect(selectRepositoryFiles([blob("same.ts"), blob("same.ts")])).toMatchObject({
      kind: "job_failure",
      reason: "invalid_tree",
    });
    expect(selectRepositoryFiles([blob("bad.ts", 1, { sha: "bad" })])).toMatchObject({
      kind: "job_failure",
      reason: "invalid_tree",
    });
  });

  it("validates custom limits", () => {
    expect(() => selectRepositoryFiles([], testLimits({ maxFileBytes: -1 }))).toThrow(RangeError);
    expect(() => selectRepositoryFiles([], testLimits({ maxTreeEntries: Number.POSITIVE_INFINITY }))).toThrow(
      RangeError,
    );
  });
});

describe("inspectRepositoryFileBytes", () => {
  it("accepts UTF-8 text and hashes the original bytes", () => {
    const bytes = asBytes("const greeting = 'hello, 世界';\n");

    expect(inspectRepositoryFileBytes(bytes)).toEqual({
      kind: "accepted",
      content: "const greeting = 'hello, 世界';\n",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.byteLength,
    });
  });

  it("preserves a UTF-8 BOM so content and the raw-byte hash remain consistent", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...asBytes("const value = 1;")]);
    const result = inspectRepositoryFileBytes(bytes);

    expect(result).toMatchObject({
      kind: "accepted",
      content: "\uFEFFconst value = 1;",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.byteLength,
    });
    if (result.kind === "accepted") {
      expect(new TextEncoder().encode(result.content)).toEqual(bytes);
    }
  });

  it("accepts zero bytes and rejects a file one byte above its size limit", () => {
    expect(inspectRepositoryFileBytes(new Uint8Array(), 0)).toMatchObject({ kind: "accepted", sizeBytes: 0 });
    expect(inspectRepositoryFileBytes(asBytes("ab"), 1)).toEqual({
      kind: "excluded",
      reason: "oversized_file",
    });
  });

  it("rejects NUL-containing and control-heavy binary content", () => {
    expect(inspectRepositoryFileBytes(new Uint8Array([0x61, 0x00, 0x62]))).toEqual({
      kind: "excluded",
      reason: "binary_content",
    });
    expect(inspectRepositoryFileBytes(new Uint8Array([0x01]))).toEqual({
      kind: "excluded",
      reason: "binary_content",
    });
  });

  it("rejects invalid UTF-8 instead of replacing malformed sequences", () => {
    expect(inspectRepositoryFileBytes(new Uint8Array([0xc3, 0x28]))).toEqual({
      kind: "excluded",
      reason: "invalid_utf8",
    });
  });

  it.each([
    "-----BEGIN PRIVATE KEY-----\nnot-a-real-key",
    `ghp_${"A".repeat(30)}`,
    `github_pat_${"A".repeat(30)}`,
    `AKIA${"A".repeat(16)}`,
    `AIza${"A".repeat(35)}`,
    `sk_live_${"A".repeat(24)}`,
    `xoxb-${"A".repeat(24)}`,
    `aws_secret_access_key=${"A".repeat(40)}`,
  ])("excludes recognized secret-like content without returning it", (secretLikeText) => {
    const result = inspectRepositoryFileBytes(asBytes(`const value = '${secretLikeText}';`));
    expect(result).toEqual({ kind: "excluded", reason: "secret_content" });
    expect(JSON.stringify(result)).not.toContain(secretLikeText);
  });

  it("does not reject ordinary code or placeholder credentials", () => {
    const text = 'const apiKey = "replace-me"; // example only';
    expect(inspectRepositoryFileBytes(asBytes(text))).toMatchObject({ kind: "accepted", content: text });
  });

  it("throws for invalid size configuration", () => {
    expect(() => inspectRepositoryFileBytes(asBytes("x"), -1)).toThrow(RangeError);
  });
});
