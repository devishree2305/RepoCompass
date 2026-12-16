export function isSameOriginRequest(request: Request): boolean {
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

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const octets = hostname.split(".");
  return octets.length === 4 && octets[0] === "127" &&
    octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

export function hasJsonContentType(value: string | null): boolean {
  return value !== null && /^application\/json(?:\s*;\s*charset=utf-8)?\s*$/i.test(value);
}
