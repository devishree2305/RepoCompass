const MAX_REPOSITORY_URL_LENGTH = 2_048;
export const MAX_REPOSITORY_REF_LENGTH = 255;

const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const FORBIDDEN_REF_CHARACTERS = new Set(["~", "^", ":", "?", "*", "[", "]", "\\"]);

export class RepositoryUrlError extends Error {
  constructor(message = "The repository URL or ref is invalid.") {
    super(message);
    this.name = "RepositoryUrlError";
  }
}

export interface ParsedRepositoryUrl {
  owner: string;
  repository: string;
  canonicalFullName: string;
}

/** Parse a public GitHub repository root URL without following or fetching it. */
export function parseRepositoryUrl(value: unknown): ParsedRepositoryUrl {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_REPOSITORY_URL_LENGTH ||
    value !== value.trim() ||
    /[\u0000-\u0020\u007f]/.test(value) ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("\\")
  ) {
    throw new RepositoryUrlError();
  }

  // Inspect the original path before URL parsing, which otherwise normalizes dot
  // segments and could hide encoded or malformed path input.
  const rawUrl = value.match(/^https:\/\/([^/?#]*)([^?#]*)$/i);
  if (!rawUrl) {
    throw new RepositoryUrlError();
  }

  if (rawUrl[1].endsWith(":")) {
    throw new RepositoryUrlError();
  }

  const rawPath = rawUrl[2] || "/";
  if (rawPath.includes("%")) {
    throw new RepositoryUrlError();
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RepositoryUrlError();
  }

  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    (url.port.length > 0 && url.port !== "443") ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new RepositoryUrlError();
  }

  const pathMatch = rawPath.match(/^\/([^/]+)\/([^/]+)\/?$/);
  if (!pathMatch) {
    throw new RepositoryUrlError();
  }

  const owner = pathMatch[1];
  const repository = pathMatch[2].replace(/\.git$/i, "");
  if (
    !repository ||
    !REPOSITORY_SEGMENT_PATTERN.test(owner) ||
    !REPOSITORY_SEGMENT_PATTERN.test(repository)
  ) {
    throw new RepositoryUrlError();
  }

  return {
    owner,
    repository,
    canonicalFullName: `${owner}/${repository}`.toLowerCase(),
  };
}

/** Validate a separately supplied Git ref; null means use the default branch. */
export function parseRepositoryRef(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_REPOSITORY_REF_LENGTH ||
    value !== value.trim() ||
    /[\u0000-\u0020\u007f]/.test(value) ||
    [...value].some((character) => FORBIDDEN_REF_CHARACTERS.has(character)) ||
    value === "@" ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.includes("//") ||
    value.includes("..") ||
    value.includes("@{") ||
    value.split("/").some((component) => component.startsWith(".") || component.toLowerCase().endsWith(".lock"))
  ) {
    throw new RepositoryUrlError("The repository ref is invalid.");
  }

  return value;
}
