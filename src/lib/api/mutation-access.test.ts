import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authorizeOwnerMutation } from "./mutation-access";
import { isSameOriginRequest } from "./request-headers";

const token = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64url");
const origin = "https://demo.example.test";
const production = { NODE_ENV: "production", REPOCOMPASS_OWNER_TOKEN: token, REPOCOMPASS_PUBLIC_ORIGIN: origin };
const headers = { Origin: origin, Host: "demo.example.test", Authorization: `Bearer ${token}` };
const local = { NODE_ENV: "development", REPOCOMPASS_ALLOW_LOCAL_MUTATIONS: "true" };

function makeRequest(overrides: Record<string, string | undefined> = {}, url = "http://internal:3000/api/repositories"): Request {
  const actual = new Headers(headers);
  for (const [name, value] of Object.entries(overrides)) if (value !== undefined) actual.set(name, value);
  return new Request(url, { method: "POST", headers: actual });
}

const check = (request: Request, env: Parameters<typeof authorizeOwnerMutation>[1] = production) =>
  authorizeOwnerMutation(request, env, 1, { failures: 0, until: 0 });

async function expectError(response: Response | null, status: number, code: string) {
  expect(response?.status).toBe(status);
  expect(response?.headers.get("cache-control")).toBe("no-store");
  const text = await response?.text();
  expect(JSON.parse(text ?? "{}")).toMatchObject({ error: { code } });
  expect(text).not.toContain(token);
}

afterEach(() => vi.unstubAllEnvs());

describe("owner mutation access", () => {
  it.each([
    { NODE_ENV: "production" },
    { NODE_ENV: "production", REPOCOMPASS_ALLOW_LOCAL_MUTATIONS: "true" },
    { ...production, REPOCOMPASS_OWNER_TOKEN: "short" },
    { ...production, REPOCOMPASS_OWNER_TOKEN: token + "=" },
    { ...production, REPOCOMPASS_PUBLIC_ORIGIN: "http://demo.example.test" },
    { ...production, REPOCOMPASS_PUBLIC_ORIGIN: `${origin}/path` },
    { ...production, REPOCOMPASS_PUBLIC_ORIGIN: "https://user@demo.example.test" },
    { NODE_ENV: "development" },
    { ...local, REPOCOMPASS_OWNER_TOKEN: "short" },
    { NODE_ENV: "test", REPOCOMPASS_ALLOW_LOCAL_MUTATIONS: "false" },
  ])("fails closed with incomplete or invalid configuration %#", async (env) => {
    await expectError(check(makeRequest(), env), 503, "mutation_access_unavailable");
  });

  it("requires the real configured origin plus direct host across TLS termination", () => {
    const request = makeRequest();
    expect(check(request)).toBeNull();
    vi.stubEnv("REPOCOMPASS_PUBLIC_ORIGIN", origin);
    expect(isSameOriginRequest(request)).toBe(true);
    expect(isSameOriginRequest(makeRequest({ Host: "internal:3000" }))).toBe(false);
  });

  it.each([
    { Origin: "https://other.example.test" },
    { Origin: "null" },
    { Origin: `${origin}/` },
    { Origin: "http://demo.example.test" },
    { Host: "other.example.test" },
    { Host: "demo.example.test:444" },
    { Host: "internal:3000", "X-Forwarded-Host": "demo.example.test", "X-Forwarded-Proto": "https" },
    { "Sec-Fetch-Site": "cross-site" },
  ])("rejects origin and host mismatch or forwarding-header spoofing %#", async (values) => {
    await expectError(check(makeRequest(values)), 403, "cross_origin");
  });

  it("rejects missing Origin or direct Host even with a valid token", async () => {
    for (const missing of ["Origin", "Host"]) {
      const actual = new Headers(headers);
      actual.delete(missing);
      actual.set("X-Forwarded-Host", "demo.example.test");
      await expectError(check(new Request("http://internal:3000", { headers: actual })), 403, "cross_origin");
    }
  });

  it.each(["", "Basic " + token, "Bearer wrong", `Bearer ${token}=`, `Bearer ${token}, Bearer ${token}`])(
    "rejects missing or invalid authorization %# with a generic challenge", async (authorization) => {
      const response = check(makeRequest({ Authorization: authorization }));
      expect(response?.headers.get("www-authenticate")).toBe('Bearer realm="RepoCompass"');
      await expectError(response, 401, "owner_authorization_required");
    },
  );

  it("supports explicit loopback-only development and tests, including Next's loopback URL rewrite", async () => {
    const request = new Request("http://localhost:3000/api/repositories", {
      headers: { Origin: "http://127.0.0.1:3000", Host: "127.0.0.1:3000" },
    });
    expect(check(request, local)).toBeNull();
    expect(check(request, { ...local, NODE_ENV: "test" })).toBeNull();
    await expectError(check(request, { ...local, NODE_ENV: "production" }), 503, "mutation_access_unavailable");
    await expectError(check(makeRequest(), local), 403, "cross_origin");
    await expectError(check(makeRequest({ Host: "evil.example.test", Origin: "https://evil.example.test" }, request.url), local), 403, "cross_origin");
    await expectError(check(makeRequest({ Host: "127.0.0.1:3001", Origin: "http://127.0.0.1:3001" }, request.url), local), 403, "cross_origin");
    await expectError(check(new Request(request.url), local), 403, "cross_origin");
  });

  it("reports bounded failed-attempt throttling without denying a valid owner", async () => {
    const window = { failures: 0, until: 0 };
    const wrong = makeRequest({ Authorization: "Bearer wrong" });
    for (let count = 0; count < 10; count++) {
      expect(authorizeOwnerMutation(wrong, production, 100, window)?.status).toBe(401);
    }
    const limited = authorizeOwnerMutation(wrong, production, 1_100, window);
    expect(limited?.headers.get("retry-after")).toBe("59");
    await expectError(limited, 429, "owner_access_rate_limited");
    expect(authorizeOwnerMutation(makeRequest(), production, 1_100, window)).toBeNull();
    expect(authorizeOwnerMutation(wrong, production, 60_100, window)?.status).toBe(401);
  });
});
