# RepoCompass deployment and operations

RepoCompass is designed for a restricted, single-instance pilot on a persistent Node.js host with PostgreSQL. The worker, API handlers and user interface share the application process. This runbook describes the deployment contract and owner acceptance checks. Hosted deployment and its operational acceptance remain pending. The [M10 deployment plan](M10_DEPLOYMENT_PLAN.md) compares researched free-tier candidates, proposes the owner gateway and records placement, cost, acceptance and rollback decisions before provisioning.

For the owner-selected M10.2 time-bounded demonstration use the [Render setup](M10_RENDER_SETUP.md), including the selected free services, dashboard fields, verified TLS requirement, owner login, migrations and backups. Idle suspension is a documented limitation subject to recovery acceptance.

## Hosting prerequisites

- Run one persistent Next.js Node.js server, continuously available while indexing or analysis work is active. Use a supervised process and a host that supports Node worker threads. Serverless request workers and static exports remain incompatible. Render idle suspension is acceptable for the bounded demonstration if restart and recovery preserve integrity. Avoid overlapping application instances where possible and verify lock contention recovery.
- Use a supported Node.js version satisfying `package.json` (22.12.0 or later). The checked-in `.nvmrc` describes the validation baseline. Preserve the repository's lockfile and install with `npm ci`.
- Retain the project working directory, `.next` production build, runtime packages including TypeScript, and `src/lib/analysis/typescript-parser-worker.cjs` plus `typescript-parser-core.cjs`. The parser worker resolves these assets from `process.cwd()`. A static export or `.next`-only copy is insufficient. Linux production runtime and production-only packaging require deployment smoke verification.
- Supply a PostgreSQL database reachable from the Node process. Use a direct PostgreSQL connection or a session-preserving connection pooler. Transaction/statement pooling is incompatible with the worker's session advisory lock. The application has one pool of up to five connections, including the worker's dedicated connection.
- Terminate HTTPS at a trusted gateway or reverse proxy. Keep the application listener private, preserve the configured public authority in the direct `Host` header, restrict admin/network access, and prevent untrusted forwarded headers from controlling admission. The gateway should enforce connection, body-size, request and rate limits for both read and write traffic. Apply HSTS at the verified HTTPS edge and check that the edge does not cache API responses.
- Permit outbound access only as needed for PostgreSQL, the fixed public GitHub API, and optional Groq inference if that feature is expressly enabled. Restrict access to shell, service logs, secrets and backups.

## Configuration and secrets

Set runtime secrets through the host's protected environment or secret store. Use `DATABASE_URL` exclusively for the application database. For a remote PostgreSQL server, require certificate and hostname verification (for example, a driver URL with `sslmode=verify-full` and a trusted CA, mounting a protected `sslrootcert` file when required). Use the provider's verified database hostname and private connection where supported. Verify certificate rejection for invalid connections on the chosen host before release. A successful SQL probe alone does not establish TLS verification.

Use a restricted database application role with privileges on only the required database objects. Provision and migrate with a separately authorized role. Keep credential values out of shell history, logs, Git, client bundles, response bodies and `NEXT_PUBLIC_` variables. Review [the environment template](../.env.example) for setting names. Omit `GITHUB_TOKEN` or use a token limited to public reads with no private repository access. The worker rechecks visibility and identity before fetching and before publication. GitHub can change visibility between checks. Published snapshots remain public until operator intervention. Admit only approved public content. Path exclusions and secret screening are heuristic.

### Owner access and budgets

- Configure `REPOCOMPASS_PUBLIC_ORIGIN` as the canonical HTTPS origin with no path or trailing slash. Generate `REPOCOMPASS_OWNER_TOKEN` in a protected secret manager from 32 cryptographically random bytes encoded as 43 unpadded base64url characters. Format checks cannot establish randomness. Rotate after suspected exposure, stop writes during rotation and restart with the new secret.
- Use a restricted owner HTTP client with the exact Origin and direct Host plus `Authorization: Bearer <owner-token>`. For browser use, an independently authenticated HTTPS gateway must strip incoming authorization and identity headers and inject the bearer **only** for authenticated owner POSTs on the two approved routes. Preserve the actual Origin and fetch metadata, protect any gateway session against CSRF and use secure, HttpOnly, SameSite cookies. Never attach this credential to general public traffic or upstream redirects. Redact headers, bodies, query strings and upstream errors from logs.
- Without an owner gateway, browser access is read-only. Missing configuration disables mutations (503). Expect 401 for absent or invalid authorization and 403 for failed origin checks. After ten failed comparisons in a local minute window the app responds with 429 to failures. Valid credentials still work. Enforce real brute-force and read traffic limits at ingress. For local development alone, omit both settings and explicitly opt in with `REPOCOMPASS_ALLOW_LOCAL_MUTATIONS=true` and `npx next dev --hostname 127.0.0.1`. Never proxy or expose that port. HTTP headers cannot prove network locality.
- Production admission allows 2 submissions/minute and 12/24 hours before GitHub, 2 active jobs globally, 1 per repository and 12 retained attempts including failures. Stop at capacity for owner review. No automatic snapshot eviction. Allow headroom for 240 MiB nominal selected source plus PostgreSQL overhead, analysis, WAL, backups, parser memory and up to 1,000 blob requests per attempt. Verify actual free-tier storage, RAM, uptime, bandwidth and connection allowances before M10.
- For live generation, the owner must inspect the correct Groq organization’s data controls for **Inference APIs**, verify the effective Zero Data Retention setting and record date, scope and decision without account identifiers or screenshots of secrets. Consult [Groq data controls](https://console.groq.com/docs/your-data). Leave disabled if unavailable or uncertain. Only after approval set `REPOCOMPASS_EXPLANATIONS_PROVIDER=groq`, `REPOCOMPASS_GROQ_FREE_TIER=1` and server-only `GROQ_API_KEY`. Unset `REPOCOMPASS_EXPLANATIONS_FAKE`. The application cannot verify plan or retention settings.
- Share a single PostgreSQL primary and ledger across callers. Live admission permits 5 requests and 7,600 estimated units/minute, 50 and 190,000/24 hours. Failed dispatches stay charged. After restoring older data or changing databases, keep outbound dispatch and submissions disabled for a full 24 hours after the last possible attempt unless complete accounting is verified.

Live generation is disabled by default. Verify the free plan, effective limits and other organization usage before activation. Explicit per-request consent is still required. No paid fallback is permitted.

## Database provisioning and migration

Review [migration guidance](../db/migrations/README.md) and apply all required numbered migrations in order to an explicitly approved deployment database. Back up existing data and record the target and applied versions before changing an existing database. Do not apply migrations through `npm run build`, the worker, or health endpoints. For a fresh deployment, use a protected libpq service profile pinned to the approved target and a credential mechanism outside source control. Sample operator commands, assuming the service profile `repocompass_migrate` is configured locally:

```sh
psql "service=repocompass_migrate" -v ON_ERROR_STOP=1 --single-transaction -f db/migrations/0001_create_repository_index_tables.sql
psql "service=repocompass_migrate" -v ON_ERROR_STOP=1 --single-transaction -f db/migrations/0002_create_analysis_tables.sql
psql "service=repocompass_migrate" -v ON_ERROR_STOP=1 --single-transaction -f db/migrations/0003_create_admission_events.sql
```

Apply each migration once. If the deployment already has migrations 0001 and 0002, apply only the reviewed migration 0003. Grant the runtime role required application privileges, including SELECT, INSERT and DELETE on `public.admission_events`. Restrict schema creation and DDL to the migration role. Verify deployed schema and privileges using the approved migration procedure. Deployment migrations are separate from the isolated `repocompass_test` acceptance process.

## Build and start

The deployment operator should build from the accepted revision and dependency lockfile in a clean workspace. It is unnecessary to expose production secrets during the build. Apply reviewed database migrations before the application process starts. Mount the server runtime environment at startup.

```sh
npm ci
npm run build
npx next start --hostname 127.0.0.1 --port 3000
```

This example assumes a same-host reverse proxy. If the platform supplies a port, pass its `PORT` in the runtime process environment or configure the Next CLI accordingly. Bind a private upstream interface reachable only by the trusted gateway if loopback is unavailable, and prevent direct public access to the Node listener. Do not expose a development server. Verify that the production build includes the required parser worker assets and the process starts from the project working directory.

Run the approved acceptance checks before opening pilot access. Never enable provider generation simply to establish basic deployment health.

## Liveness, readiness and worker recovery

| Endpoint | Healthy response | Unavailable response | Purpose |
| --- | --- | --- | --- |
| `/api/health` | `200` | Transport or process failure | Application liveness, independent of PostgreSQL and GitHub |
| `/api/health/database` | `200` | `503` | Independent SQL connectivity with a three-second pool connection timeout and one-second query read timeout |
| `/api/health/worker` | `200` | `503` | Recent advisory-lock ownership observed in the same Node process, after startup recovery |

All three probes return generic JSON with `Cache-Control: no-store`. They do not fetch GitHub or invoke a model. The worker endpoint reads in-process readiness and issues no SQL of its own. In production it requires a successful lock observation within ten seconds and a worker that has not begun shutting down or lost ownership. It is deliberately conservative if the worker's database connection is blocked. These health responses are independent checks. A successful liveness or database check alone cannot establish that indexing work will run.

For rollout, require all three endpoints healthy. If instrumentation cannot start the worker, the application may still serve reads and will log a generic startup failure. Verify runtime environment, migration state, reachability and the absence of another lock-owning process. If the worker loses its lock, it cancels active work and stops claiming; readiness becomes unavailable. Correct the cause and restart the supervised application. Do not assume automatic lock reacquisition. Use a readiness policy with a grace window for transient SQL delays and separate application liveness from dependency failures to avoid immediate restart loops.

Drain external writes before stopping the process. The worker has shutdown handlers that stop new claims and drain active jobs subject to job deadlines (indexing five minutes, analysis one minute). Platform shutdown deadlines can terminate the process earlier. Allow sufficient termination grace where possible and test the actual platform's signal handling, including a production `next start` stop. After a forced termination, the advisory lock is released with the lost PostgreSQL session and the next lock owner recovers interrupted jobs/runs according to the existing worker rules. A previous successful snapshot remains readable; do not delete retained snapshots as a recovery action. Verify recovery on the actual host before release.

## Public read safety and operational acceptance

The public pilot exposes indexed public-repository metadata and stored source through bounded, snapshot-pinned APIs. API result routes use `Cache-Control: no-store`. Basic global response headers deny framing, disable content sniffing, suppress referrers and disable unused camera, microphone and geolocation permissions. The framework-specific power banner is disabled. Verify the headers through the HTTPS edge. An enforced full script CSP needs separate compatibility validation with the Next.js and graph UI; do not assume these basic protections provide a full CSP.

Owner local acceptance on December 18, 2026 used `npx next dev --hostname 127.0.0.1 --port 3001` with explicit local mutation opt-in and absent production origin/token settings. All three health probes returned 200 with the configured security headers. Four HTTP checks and eight browser checks passed, and the owner confirmed normal idle-worker restart. The existing snapshot remained readable. Live and fake providers were disabled. The owner also confirmed the Groq free plan and Inference APIs Zero Data Retention. Full restore, forced active-job recovery and hosted HTTPS acceptance remain pending. See [test evidence](EVIDENCE_PACK.md#stage-4--test).

Before wider access, verify:

- All three health endpoints through the approved host, including generic failure responses and worker restart/recovery behavior.
- Public reads of an approved repository and an earlier successful snapshot, including source content and analysis results. Confirm the gateway honors no-store and applies public read controls.
- Anonymous/invalid mutation rejection, owner authorization, origin/host binding, admission and quota enforcement, and controlled indexing of an approved small public repository. Confirm the worker publishes a successful snapshot and an analysis run and the graph, Search and Explain interfaces are reachable as intended.
- Backup/restore and migration compatibility, TLS verification, restricted database roles, credential rotation, retained source storage capacity, provider account usage, sanitized operational logs, basic response headers and gateway limits. Keep alerting on prolonged queued jobs, worker readiness failures, PostgreSQL availability, GitHub limits and provider quota errors.
- Owner-approved provider retention configuration and separate explicitly authorized live inference acceptance if pilot generation is enabled. No provider call is needed for basic application readiness.

For rollback, disable new mutations, preserve PostgreSQL and its schema/data, and stop the failed revision before restarting the last compatible reviewed application. Keep mutations blocked if the prior revision lacks owner or ledger enforcement. Check schema compatibility before selecting a prior revision. If a database rollback is necessary, use the approved backup and restore procedure after assessing retained data and expected data loss. Verify readiness and prior successful snapshot visibility before restoring owner access.

These are owner-operated deployment checks and are not represented as completed by source review, mocked tests or local builds.
