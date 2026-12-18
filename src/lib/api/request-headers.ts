export function isSameOriginRequest(request: Request): boolean {
  // An explicitly configured origin describes the public TLS endpoint. Direct
  // Host and Origin must match even when the internal Node connection uses HTTP.
  const configured = process.env.REPOCOMPASS_PUBLIC_ORIGIN;
  if (configured) {
    const origin = parsePublicOrigin(configured);
    return origin !== null && isConfiguredOriginRequest(request, origin);
  }
  if (request.headers.get("sec-fetch-site")?.toLowerCase() === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.username !== "" || parsedOrigin.password !== "" ||
        parsedOrigin.pathname !== "/" || parsedOrigin.search !== "" || parsedOrigin.hash !== "") {
      return false;
    }

    const requestUrl = new URL(request.url);
    // Next.js canonicalizes loopback hosts in NextRequest.url to "localhost".
    // Bind the Origin comparison to the direct Host authority only for that
    // specific rewrite; forwarded headers are deliberately not consulted.
    if (requestUrl.hostname === "localhost") {
      const host = request.headers.get("host");
      if (host !== null) {
        const incomingAuthority = new URL(`${requestUrl.protocol}//${host}`);
        if (incomingAuthority.username !== "" || incomingAuthority.password !== "" ||
            incomingAuthority.pathname !== "/" || incomingAuthority.search !== "" ||
            incomingAuthority.hash !== "") {
          return false;
        }
        if (incomingAuthority.hostname !== "localhost" &&
            isLoopbackHostname(incomingAuthority.hostname)) {
          return parsedOrigin.origin === incomingAuthority.origin;
        }
      }
    }

    return parsedOrigin.origin === requestUrl.origin;
  } catch {
    return false;
  }
}

export function parsePublicOrigin(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const origin = new URL(value);
    return origin.protocol === "https:" && origin.origin === value ? origin : null;
  } catch {
    return null;
  }
}

export function isConfiguredOriginRequest(request: Request, origin: URL): boolean {
  return request.headers.get("sec-fetch-site")?.toLowerCase() !== "cross-site" &&
    request.headers.get("origin") === origin.origin &&
    request.headers.get("host")?.toLowerCase() === origin.host;
}

export function isLoopbackMutationRequest(request: Request): boolean {
  if (request.headers.get("sec-fetch-site")?.toLowerCase() === "cross-site") return false;
  try {
    const url = new URL(request.url);
    if (!["http:", "https:"].includes(url.protocol) || !isLoopbackHostname(url.hostname)) return false;
    const host = request.headers.get("host");
    // Next.js rewrites loopback IP authorities to localhost in its URL. A
    // direct loopback Host at the same port preserves the original authority.
    const direct = host === null ? url : new URL(`${url.protocol}//${host}`);
    if (!isLoopbackHostname(direct.hostname) || direct.port !== url.port ||
        direct.username || direct.password || (host !== null && (direct.pathname !== "/" || direct.search || direct.hash))) return false;
    if (url.hostname !== "localhost" && direct.hostname !== url.hostname) return false;
    return request.headers.get("origin") === direct.origin;
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const octets = hostname.split(".");
  return octets.length === 4 && octets[0] === "127" &&
    octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

export function hasJsonContentType(value: string | null): boolean {
  return value !== null && /^application\/json(?:\s*;\s*charset=utf-8)?\s*$/i.test(value);
}
