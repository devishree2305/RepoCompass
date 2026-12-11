import { createHash } from "node:crypto";
import type { GitHubTreeEntry } from "../github/client";

export const DEFAULT_INDEXING_LIMITS = Object.freeze({
  maxTreeEntries: 10_000,
  maxSelectedBlobs: 1_000,
  maxFileBytes: 256 * 1024,
  maxAggregateBytes: 20 * 1024 * 1024,
});

export type RepositoryFileType = "source" | "config" | "documentation" | "other";

export type FileExclusionReason =
  | "unsafe_path"
  | "directory"
  | "symlink"
  | "submodule"
  | "unsupported_mode"
  | "generated_path"
  | "secret_path"
  | "binary_extension"
  | "generated_file"
  | "oversized_file"
  | "binary_content"
  | "invalid_utf8"
  | "secret_content";

export interface IndexingLimits {
  maxTreeEntries: number;
  maxSelectedBlobs: number;
  maxFileBytes: number;
  maxAggregateBytes: number;
}

export interface SelectedRepositoryFile {
  path: string;
  blobSha: string;
  sizeBytes: number;
  extension: string | null;
  fileType: RepositoryFileType;
  language: string | null;
}

export type FileSelectionResult =
  | {
      kind: "selected";
      files: SelectedRepositoryFile[];
      selectedBytes: number;
      exclusions: Partial<Record<FileExclusionReason, number>>;
    }
  | {
      kind: "job_failure";
      reason:
        | "tree_entry_limit"
        | "selected_blob_limit"
        | "aggregate_size_limit"
        | "invalid_tree";
      observed: number;
      limit: number;
      exclusions: Partial<Record<FileExclusionReason, number>>;
    };

export type FileContentInspection =
  | { kind: "accepted"; content: string; sha256: string; sizeBytes: number }
  | { kind: "excluded"; reason: "oversized_file" | "binary_content" | "invalid_utf8" | "secret_content" };

const SOURCE_LANGUAGES: Record<string, string> = {
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  ts: "TypeScript",
  tsx: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  css: "CSS",
  scss: "SCSS",
  html: "HTML",
  py: "Python",
  go: "Go",
  rs: "Rust",
  java: "Java",
  c: "C",
  h: "C",
  cc: "C++",
  cpp: "C++",
  hpp: "C++",
  rb: "Ruby",
  php: "PHP",
  sql: "SQL",
  sh: "Shell",
  bash: "Shell",
  ps1: "PowerShell",
  vue: "Vue",
  svelte: "Svelte",
  graphql: "GraphQL",
  gql: "GraphQL",
};

const CONFIG_EXTENSIONS = new Set([
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "ini",
  "xml",
  "properties",
  "conf",
  "config",
  "lock",
  "gradle",
  "editorconfig",
]);

const DOCUMENTATION_EXTENSIONS = new Set(["md", "mdx", "rst", "adoc", "txt", "asciidoc"]);

const SPECIAL_CONFIG_NAMES = new Set([
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".npmignore",
  ".nvmrc",
  ".prettierrc",
  "dockerfile",
  "makefile",
  "justfile",
  "procfile",
]);

const DOCUMENTATION_NAMES = /^(readme|license|licence|changelog|changes|contributing|code_of_conduct|authors|copying)(\.|$)/i;
const SECRET_PATH_NAMES = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|auth\.json|credentials?(?:\..*)?|secrets?(?:\..*)?|.*(?:client[-_]?secret|service[-_]?account).*)$/i;
const SECRET_KEY_EXTENSIONS = new Set(["pem", "key", "p12", "pfx", "jks", "keystore"]);
const SECRET_KEY_NAMES = /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|private_key)(?:\..*)?$/i;
const SECRET_DIRECTORIES = new Set([".aws", ".ssh", ".gnupg", "secrets", "credentials", "private-keys"]);

const GENERATED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "node_modules",
  "bower_components",
  "vendor",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  "storybook-static",
  "generated",
  "__generated__",
]);

const BINARY_EXTENSIONS = new Set([
  "7z", "a", "avi", "bin", "bmp", "class", "db", "dll", "dylib", "eot", "exe", "gif", "gz",
  "ico", "jar", "jpeg", "jpg", "keystore", "mp3", "mp4", "o", "pdf", "png", "pyc", "pyo",
  "rar", "so", "sqlite", "svgz", "tar", "tgz", "tif", "tiff", "wasm", "webm", "webp", "woff",
  "woff2", "xls", "xlsx", "zip",
]);

const SECRET_CONTENT_PATTERNS = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/i,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
  /\baws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{32,}/i,
];

const UNSAFE_TEXT_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const GIT_SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
export const MAX_REPOSITORY_PATH_LENGTH = 1_024;

export function isSafeRelativePosixPath(path: unknown): path is string {
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.length > MAX_REPOSITORY_PATH_LENGTH ||
    path.startsWith("/") ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f-\u009f]/.test(path)
  ) {
    return false;
  }

  const segments = path.split("/");
  return segments.every(
    (segment, index) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      !(index === 0 && /^[a-z]:/i.test(segment)),
  );
}

export function classifyRepositoryFile(path: string): {
  extension: string | null;
  fileType: RepositoryFileType;
  language: string | null;
} {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const lowerBasename = basename.toLowerCase();
  const extensionIndex = basename.lastIndexOf(".");
  const extension = extensionIndex > 0 ? basename.slice(extensionIndex + 1).toLowerCase() : null;

  if (DOCUMENTATION_NAMES.test(basename) || (extension && DOCUMENTATION_EXTENSIONS.has(extension))) {
    return { extension: extension ? `.${extension}` : null, fileType: "documentation", language: null };
  }

  if (SPECIAL_CONFIG_NAMES.has(lowerBasename) || (extension && CONFIG_EXTENSIONS.has(extension))) {
    return { extension: extension ? `.${extension}` : null, fileType: "config", language: null };
  }

  const language = extension ? SOURCE_LANGUAGES[extension] ?? null : null;
  if (language) {
    return { extension: `.${extension}`, fileType: "source", language };
  }

  return { extension: extension ? `.${extension}` : null, fileType: "other", language: null };
}

export function selectRepositoryFiles(
  entries: readonly GitHubTreeEntry[],
  limits: IndexingLimits = DEFAULT_INDEXING_LIMITS,
): FileSelectionResult {
  assertValidLimits(limits);
  const exclusions: Partial<Record<FileExclusionReason, number>> = {};

  if (entries.length > limits.maxTreeEntries) {
    return jobFailure("tree_entry_limit", entries.length, limits.maxTreeEntries, exclusions);
  }

  const candidates: SelectedRepositoryFile[] = [];
  const seenPaths = new Set<string>();

  for (const entry of [...entries].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    if (!isSafeRelativePosixPath(entry.path)) {
      countExclusion(exclusions, "unsafe_path");
      continue;
    }
    if (entry.type === "tree") {
      countExclusion(exclusions, "directory");
      continue;
    }
    if (entry.type === "commit") {
      countExclusion(exclusions, "submodule");
      continue;
    }
    if (entry.mode === "120000") {
      countExclusion(exclusions, "symlink");
      continue;
    }
    if (entry.mode !== "100644" && entry.mode !== "100755") {
      countExclusion(exclusions, "unsupported_mode");
      continue;
    }
    if (!Number.isSafeInteger(entry.size) || (entry.size as number) < 0 || !GIT_SHA_PATTERN.test(entry.sha)) {
      return jobFailure("invalid_tree", candidates.length + 1, entries.length, exclusions);
    }

    const exclusion = getPathExclusion(entry.path);
    if (exclusion) {
      countExclusion(exclusions, exclusion);
      continue;
    }
    const classification = classifyRepositoryFile(entry.path);
    if (classification.extension && BINARY_EXTENSIONS.has(classification.extension.slice(1))) {
      countExclusion(exclusions, "binary_extension");
      continue;
    }
    if (isGeneratedFile(entry.path)) {
      countExclusion(exclusions, "generated_file");
      continue;
    }
    if (entry.size! > limits.maxFileBytes) {
      countExclusion(exclusions, "oversized_file");
      continue;
    }
    if (seenPaths.has(entry.path)) {
      return jobFailure("invalid_tree", candidates.length + 1, entries.length, exclusions);
    }
    seenPaths.add(entry.path);

    candidates.push({
      path: entry.path,
      blobSha: entry.sha,
      sizeBytes: entry.size!,
      ...classification,
    });
    if (candidates.length > limits.maxSelectedBlobs) {
      return jobFailure("selected_blob_limit", candidates.length, limits.maxSelectedBlobs, exclusions);
    }
  }

  let selectedBytes = 0;
  for (const candidate of candidates) {
    if (candidate.sizeBytes > limits.maxAggregateBytes - selectedBytes) {
      return jobFailure(
        "aggregate_size_limit",
        selectedBytes + candidate.sizeBytes,
        limits.maxAggregateBytes,
        exclusions,
      );
    }
    selectedBytes += candidate.sizeBytes;
  }

  return { kind: "selected", files: candidates, selectedBytes, exclusions };
}

export function inspectRepositoryFileBytes(
  bytes: Uint8Array,
  maxFileBytes = DEFAULT_INDEXING_LIMITS.maxFileBytes,
): FileContentInspection {
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0) {
    throw new RangeError("File size limit must be a non-negative safe integer.");
  }
  if (bytes.byteLength > maxFileBytes) {
    return { kind: "excluded", reason: "oversized_file" };
  }
  if (bytes.some((byte) => byte === 0)) {
    return { kind: "excluded", reason: "binary_content" };
  }

  let content: string;
  try {
    // Preserve a UTF-8 BOM so re-encoding the stored text yields the exact
    // bytes covered by the raw-content SHA-256.
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { kind: "excluded", reason: "invalid_utf8" };
  }

  if (UNSAFE_TEXT_CONTROLS.test(content)) {
    return { kind: "excluded", reason: "binary_content" };
  }
  if (SECRET_CONTENT_PATTERNS.some((pattern) => pattern.test(content))) {
    return { kind: "excluded", reason: "secret_content" };
  }

  return {
    kind: "accepted",
    content,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.byteLength,
  };
}

function getPathExclusion(path: string): FileExclusionReason | undefined {
  const parts = path.split("/");
  const lowerParts = parts.map((part) => part.toLowerCase());
  const basename = lowerParts.at(-1)!;

  if (lowerParts.slice(0, -1).some((part) => GENERATED_DIRECTORIES.has(part))) {
    return "generated_path";
  }

  if (lowerParts.slice(0, -1).some((part) => SECRET_DIRECTORIES.has(part))) {
    return "secret_path";
  }

  const extensionIndex = basename.lastIndexOf(".");
  const extension = extensionIndex > 0 ? basename.slice(extensionIndex + 1) : "";
  if (SECRET_PATH_NAMES.test(basename) || SECRET_KEY_NAMES.test(basename) || SECRET_KEY_EXTENSIONS.has(extension)) {
    return "secret_path";
  }

  return undefined;
}

function isGeneratedFile(path: string): boolean {
  const basename = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return (
    basename.endsWith(".map") ||
    /(?:\.min|\.bundle|\.generated)\.[^.]+$/.test(basename) ||
    basename.startsWith("generated-")
  );
}

function countExclusion(
  exclusions: Partial<Record<FileExclusionReason, number>>,
  reason: FileExclusionReason,
): void {
  exclusions[reason] = (exclusions[reason] ?? 0) + 1;
}

function jobFailure(
  reason: Extract<FileSelectionResult, { kind: "job_failure" }>['reason'],
  observed: number,
  limit: number,
  exclusions: Partial<Record<FileExclusionReason, number>>,
): FileSelectionResult {
  return { kind: "job_failure", reason, observed, limit, exclusions };
}

function assertValidLimits(limits: IndexingLimits): void {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative safe integer.`);
    }
  }
}
