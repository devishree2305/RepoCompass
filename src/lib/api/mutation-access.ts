// Server-only access control for the two endpoints that create paid or
// resource-intensive work. The browser never receives the owner credential.
import { timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { isConfiguredOriginRequest, isLoopbackMutationRequest, parsePublicOrigin } from "./request-headers";

const FAILURE_LIMIT = 10;
const FAILURE_WINDOW_MS = 60_000;
type FailureWindow = { failures: number; until: number };
const shared = globalThis as typeof globalThis & { repoCompassOwnerFailures?: FailureWindow };

interface MutationEnvironment {
  NODE_ENV?: string;
  REPOCOMPASS_PUBLIC_ORIGIN?: string;
  REPOCOMPASS_OWNER_TOKEN?: string;
  REPOCOMPASS_ALLOW_LOCAL_MUTATIONS?: string;
}

const errors = {
  owner_authorization_required: [401, "Owner authorization is required for this operation."],
  cross_origin: [403, "The mutation request could not be verified."],
  mutation_access_unavailable: [503, "Mutation access is unavailable."],
  owner_access_rate_limited: [429, "Too many unsuccessful access attempts. Try again later."],
} as const;

function reject(code: keyof typeof errors, retryAfter?: number): Response {
  const [status, message] = errors[code];
  return Response.json({ error: { code, message } }, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...(status === 401 ? { "WWW-Authenticate": 'Bearer realm="RepoCompass"' } : {}),
      ...(retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) }),
    },
  });
}

function parseOwnerToken(value: string | undefined): Buffer | null {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  // Require the canonical encoding of exactly 32 bytes. The operator must
  // generate these bytes from a cryptographically secure random source.
  return bytes.length === 32 && bytes.toString("base64url") === value ? bytes : null;
}

function matchesCredential(request: Request, secret: Buffer): boolean {
  const header = request.headers.get("authorization");
  const token = header?.length === 50 ? /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header)?.[1] : undefined;
  const presented = parseOwnerToken(token);
  // Compare fixed-size buffers even for a missing or malformed credential.
  const equal = timingSafeEqual(secret, presented ?? Buffer.alloc(32));
  return presented !== null && equal;
}

/** Return null only when the caller is allowed to enter the mutation handler. */
export function authorizeOwnerMutation(
  request: Request,
  environment: MutationEnvironment = process.env,
  now = performance.now(),
  failures: FailureWindow = shared.repoCompassOwnerFailures ??= { failures: 0, until: 0 },
): Response | null {
  const { REPOCOMPASS_OWNER_TOKEN: token, REPOCOMPASS_PUBLIC_ORIGIN: publicOrigin } = environment;
  const local = environment.REPOCOMPASS_ALLOW_LOCAL_MUTATIONS === "true" &&
    (environment.NODE_ENV === "development" || environment.NODE_ENV === "test");
  if (!token && !publicOrigin && local) {
    return isLoopbackMutationRequest(request) ? null : reject("cross_origin");
  }

  const secret = parseOwnerToken(token);
  const origin = parsePublicOrigin(publicOrigin);
  if (!secret || !origin) return reject("mutation_access_unavailable");
  if (!isConfiguredOriginRequest(request, origin)) return reject("cross_origin");
  if (matchesCredential(request, secret)) return null;

  // One bounded process-local failure window. A valid credential never
  // loses access due to traffic from unauthorized callers. Failed callers
  // get a throttled response, with ingress-level enforcement still required.
  if (now >= failures.until) {
    failures.until = now + FAILURE_WINDOW_MS;
    failures.failures = 0;
  }
  if (failures.failures >= FAILURE_LIMIT) {
    return reject("owner_access_rate_limited", Math.max(1, Math.ceil((failures.until - now) / 1_000)));
  }
  failures.failures++;
  return reject("owner_authorization_required");
}
