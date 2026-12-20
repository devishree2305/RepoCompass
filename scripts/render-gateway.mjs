import { createServer, request } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

const mutation = /^\/api\/repositories(?:\/[0-9a-fA-F-]{36}\/explanations)?$/;
const cookieName = "__Host-repocompass-owner";
const allowedHeaders = [
  "accept", "accept-language", "content-type", "origin", "sec-fetch-site",
  "rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch",
  "next-url", "if-none-match", "if-modified-since", "range",
];

function validSecret(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value;
}

function equal(a, b) {
  return validSecret(a) && validSecret(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function readConfiguration(env) {
  let origin;
  try { origin = new URL(env.REPOCOMPASS_PUBLIC_ORIGIN ?? ""); }
  catch { throw new Error("Invalid gateway configuration"); }
  const bearer = env.REPOCOMPASS_OWNER_TOKEN;
  const password = env.REPOCOMPASS_GATEWAY_PASSWORD;
  if (origin.protocol !== "https:" || origin.origin !== env.REPOCOMPASS_PUBLIC_ORIGIN ||
      !validSecret(bearer) || !validSecret(password) || equal(bearer, password)) {
    throw new Error("Invalid gateway configuration");
  }
  return { origin, bearer, password };
}

export function requireVerifiedDatabaseTls(env) {
  let url;
  try { url = new URL(env.DATABASE_URL ?? ""); }
  catch { throw new Error("Verified database URL is required."); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      url.searchParams.getAll("sslmode").length !== 1 ||
      url.searchParams.get("sslmode") !== "verify-full" ||
      url.searchParams.has("ssl") || env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("Database TLS verification is required.");
  }
}

function reply(res, status, message, headers = {}) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=86400", ...headers });
  res.end(message);
}

function mutationError(res, status, code, message) {
  reply(res, status, JSON.stringify({ error: { code, message } }), {
    "Content-Type": "application/json; charset=utf-8",
    ...(status === 429 ? { "Retry-After": "60" } : {}),
  });
}

async function body(req) {
  const length = req.headers["content-length"];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > 4096)) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 4096) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Private Next listener; only the gateway receives external traffic. */
export function createGateway(config, upstreamPort, now = Date.now) {
  let session;
  let expires = 0;
  let active = 0;
  const counters = new Map();
  function limited(key, max) {
    const minute = Math.floor(now() / 60000);
    const old = counters.get(key);
    const count = old?.minute === minute ? old.count + 1 : 1;
    counters.set(key, { minute, count });
    return count > max;
  }
  function authorized(req) {
    const cookies = (req.headers.cookie ?? "").split(";").map(c => c.trim())
      .filter(c => c.startsWith(cookieName + "="));
    return Boolean(session && now() < expires && cookies.length === 1 &&
      equal(cookies[0].slice(cookieName.length + 1), session));
  }
  function sameOrigin(req) {
    return req.headers.origin === config.origin.origin && req.headers["sec-fetch-site"] !== "cross-site";
  }
  const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 15000, headersTimeout: 10000, connectionsCheckingInterval: 5000 }, async (req, res) => {
    const url = req.url ?? "";
    const method = req.method;
    const health = method === "GET" && url === "/api/health";
    if (!url.startsWith("/") || url.startsWith("//") || url.includes("\\") ||
        (!health && req.headers.host?.toLowerCase() !== config.origin.host)) return reply(res, 403, "Request cannot be verified.");
    if (active >= 16 || (!health && limited("all", 480))) return reply(res, 429, "Try again shortly.", { "Retry-After": "60" });
    active++;
    res.once("close", () => { active--; });
    try {
      if (url === "/owner-login" && method === "GET") {
        return reply(res, 200, `<!doctype html><html lang="en"><meta charset="utf-8"><title>RepoCompass owner</title>
          <h1>Owner access</h1><form method="post" action="/owner-login"><label>Owner gateway credential
          <input name="password" type="password" required autocomplete="current-password"></label>
          <button type="submit">Sign in</button></form><form method="post" action="/owner-logout">
          <button type="submit">Sign out</button></form><p><a href="/">Return to RepoCompass</a></p></html>`,
          // A native form POST under no-referrer sends Origin: null. Keep the
          // public HTTPS origin for the strict CSRF check without exposing paths.
          { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "strict-origin", "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
      }
      if (url === "/owner-login" && method === "POST") {
        if (!sameOrigin(req)) return reply(res, 403, "Request cannot be verified.");
        if (limited("login", 10)) return reply(res, 429, "Try again shortly.", { "Retry-After": "60" });
        if (req.headers["content-type"] !== "application/x-www-form-urlencoded") return reply(res, 415, "Invalid form.");
        const data = await body(req);
        const values = data && new URLSearchParams(data.toString()).getAll("password");
        if (!data || values.length !== 1 || !equal(values[0], config.password)) return reply(res, 401, "Owner authorization required.");
        session = randomBytes(32).toString("base64url");
        expires = now() + 30 * 60000;
        return reply(res, 303, "Signed in.", { Location: "/", "Set-Cookie": `${cookieName}=${session}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=1800` });
      }
      if (url === "/owner-logout" && method === "POST") {
        if (!sameOrigin(req) || !authorized(req)) return reply(res, 403, "Request cannot be verified.");
        session = undefined;
        return reply(res, 303, "Signed out.", { Location: "/", "Set-Cookie": `${cookieName}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` });
      }
      let payload;
      if (method === "POST") {
        if (!mutation.test(url)) return reply(res, 405, "Method not allowed.");
        if (!sameOrigin(req)) return mutationError(res, 403, "cross_origin", "Request cannot be verified.");
        if (!authorized(req)) return mutationError(res, 401, "owner_authorization_required", "Owner authorization required.");
        if (limited("mutation", 30)) return mutationError(res, 429, "owner_access_rate_limited", "Try again shortly.");
        payload = await body(req);
        if (payload === null) return reply(res, 413, "Request too large.");
      } else if (method !== "GET" && method !== "HEAD") {
        return reply(res, 405, "Method not allowed.");
      } else if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) > 0) {
        return reply(res, 400, "Unexpected request body.");
      }
      if (!health && url.startsWith("/api/") && limited("api", 180)) return reply(res, 429, "Try again shortly.", { "Retry-After": "60" });
      const headers = { host: config.origin.host, "x-forwarded-proto": "https" };
      for (const name of allowedHeaders) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
      if (method === "POST") {
        headers.authorization = "Bearer " + config.bearer;
        headers["content-length"] = payload.length;
      }
      const upstream = request({ hostname: "127.0.0.1", port: upstreamPort, path: url, method, headers, timeout: 30000 }, response => {
        const result = { ...response.headers };
        for (const name of ["connection", "keep-alive", "transfer-encoding", "upgrade", "trailer", "proxy-authenticate", "set-cookie"]) delete result[name];
        result["strict-transport-security"] = "max-age=86400";
        res.writeHead(response.statusCode ?? 502, result);
        response.on("error", () => res.destroy());
        response.pipe(res);
      });
      upstream.on("timeout", () => upstream.destroy());
      upstream.on("error", () => { if (!res.headersSent) reply(res, 503, "Application unavailable."); else res.destroy(); });
      res.once("close", () => upstream.destroy());
      upstream.end(payload);
    } catch {
      if (!res.headersSent) reply(res, 400, "Request could not be processed.");
      else res.destroy();
    }
  });
  server.maxConnections = 64;
  return server;
}
