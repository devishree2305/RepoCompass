import { builtinModules } from "node:module";
import { dirname, extname, join, normalize } from "node:path/posix";
import { classifyRepositoryFile, isSafeRelativePosixPath } from "../indexing/file-selection";
import type { SyntacticModuleReference } from "./types";

export type ModuleResolutionStatus = "internal" | "external" | "unresolved" | "ambiguous" | "unsupported" | "local";

export interface ModuleResolution {
  sourcePath: string;
  specifier: string | null;
  status: ModuleResolutionStatus;
  targetPath?: string;
  candidates?: string[];
  externalKind?: "node_builtin" | "bare_package";
  reason?: "nonliteral" | "invalid_source_path" | "source_not_in_manifest" | "invalid_specifier" | "root_escape" | "missing_target";
}
const SOURCE_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"] as const;
const EXTENSION_MAPPINGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
});
const BUILTINS = new Set(builtinModules.flatMap((name) => [name, name.startsWith("node:") ? name.slice(5) : `node:${name}`]));

function isSupportedSource(path: string): boolean {
  const language = classifyRepositoryFile(path).language;
  return language === "JavaScript" || language === "TypeScript";
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hasNul(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) if (value.charCodeAt(index) === 0) return true;
  return false;
}

export class SnapshotModuleResolver {
  private readonly manifest: ReadonlySet<string>;

  constructor(paths: readonly string[]) {
    const manifest = new Set<string>();
    for (const path of paths) {
      if (!isSafeRelativePosixPath(path)) throw new RangeError("Snapshot manifest contains an invalid relative path.");
      if (manifest.has(path)) throw new RangeError("Snapshot manifest contains a duplicate path.");
      manifest.add(path);
    }
    this.manifest = manifest;
  }

  resolve(sourcePath: string, reference: Pick<SyntacticModuleReference, "kind" | "specifier" | "specifierTruncated">): ModuleResolution {
    const base = { sourcePath, specifier: reference.specifier };
    if (!isSafeRelativePosixPath(sourcePath)) return { ...base, status: "unsupported", reason: "invalid_source_path" };
    if (!this.manifest.has(sourcePath)) return { ...base, status: "unsupported", reason: "source_not_in_manifest" };
    if (reference.kind === "local-export" || reference.kind === "local-alias") return { ...base, status: "local" };
    if (reference.specifierTruncated) return { ...base, status: "unsupported", reason: "invalid_specifier" };
    if (!reference.specifier || reference.kind === "computed-import" || reference.kind === "nonliteral-require") {
      return { ...base, status: "unsupported", reason: "nonliteral" };
    }

    const specifier = reference.specifier;
    const builtinName = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
    if (BUILTINS.has(specifier) || BUILTINS.has(builtinName)) return { ...base, status: "external", externalKind: "node_builtin" };
    if (hasNul(specifier) || specifier.includes("\\") || specifier.length > 256
      || specifier.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(specifier)) {
      return { ...base, status: "unsupported", reason: "invalid_specifier" };
    }
    if (!(specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../"))) {
      return { ...base, status: "external", externalKind: "bare_package" };
    }

    const inputSegments = specifier.split("/");
    if (inputSegments.some((part, index) => part === "" && index !== 0 && index !== inputSegments.length - 1)) {
      return { ...base, status: "unsupported", reason: "invalid_specifier" };
    }
    const normalized = normalize(join(dirname(sourcePath), specifier));
    if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
      return { ...base, status: "unsupported", reason: "root_escape" };
    }
    if (!isSafeRelativePosixPath(normalized)) return { ...base, status: "unsupported", reason: "invalid_specifier" };

    const extension = extname(normalized).toLowerCase();
    const exact = this.matchTier([normalized]);
    if (exact) return { ...base, ...exact };
    if (extension) {
      const mappedExtensions = EXTENSION_MAPPINGS[extension] ?? [];
      if (mappedExtensions.length > 0) {
        const stem = normalized.slice(0, normalized.length - extname(normalized).length);
        const mapped = this.matchTier(mappedExtensions.map((mappedExtension) => `${stem}${mappedExtension}`));
        if (mapped) return { ...base, ...mapped };
      }
      return { ...base, status: "unresolved", reason: "missing_target" };
    }

    const extensionless = this.matchTier(SOURCE_EXTENSIONS.map((candidateExtension) => `${normalized}${candidateExtension}`));
    if (extensionless) return { ...base, ...extensionless };
    const indexFiles = this.matchTier(SOURCE_EXTENSIONS.map((candidateExtension) => join(normalized, `index${candidateExtension}`)));
    if (indexFiles) return { ...base, ...indexFiles };
    return { ...base, status: "unresolved", reason: "missing_target" };
  }

  private matchTier(candidates: readonly string[]): Pick<ModuleResolution, "status" | "targetPath" | "candidates"> | null {
    const matches = [...new Set(candidates.filter((candidate) => this.manifest.has(candidate) && isSupportedSource(candidate)))].sort(compareText);
    if (matches.length === 0) return null;
    if (matches.length === 1) return { status: "internal", targetPath: matches[0] };
    return { status: "ambiguous", candidates: matches };
  }
}
