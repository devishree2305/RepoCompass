# Render Free demonstration setup — M10

The owner confirmed Free database provisioning, initial empty-schema backup and isolated restore on December 18–19. See the [owner provisioning and recovery evidence](EVIDENCE_PACK.md#m103-owner-provisioning-and-recovery). The owner confirmed the restricted-role changes on Singapore Render PostgreSQL 17.12 and a successful Windows Node TLS retest on December 19, 2026. See the [acceptance record](EVIDENCE_PACK.md#stage-4--test). The settings below describe the intended release. Earlier dashboard observations showed `main`, direct Next startup, Node 22.12.0 and an administrative internal connection. Those observations may be stale. The active service revision, settings and hosted behavior remain unverified.

## Provider constraints

Render's [free tier](https://render.com/docs/free) and [compute plans](https://render.com/docs/compute-plans) list 512 MB RAM, 0.1 CPU, 750 running hours per workspace/month, idle suspension after 15 minutes without inbound requests, approximately one-minute wake-up, and ephemeral web storage. Free web services lack SSH and one-off jobs. Each workspace allows one active free PostgreSQL database with 256 MB RAM, 0.1 CPU, up to 100 connections and 1 GB storage. It expires after 30 days and has no managed backups. Export before expiry and use a separately approved isolated restore target outside the service. Read-only access resumes when the service wakes and the database remains available. An interrupted attempt may fail and require an explicit owner retry. Use the existing recovery logic and previous successful snapshot; do not run keepalive traffic. Leave the workspace on Hobby/Free without a payment method or paid add-ons. Render suspends free services or disables new builds when included bandwidth/build minutes are exhausted without payment. External database requests also count toward service-initiated traffic restrictions.

Render provides [native Node.js](https://render.com/docs/node-version), [a public managed HTTPS endpoint](https://render.com/docs/tls), and [a single public service port](https://render.com/docs/web-services). Use the checked-in native gateway with Next on private loopback. The launcher rejects missing or downgraded database TLS configuration. The 192 MiB application old-generation cap is a starting allowance, with the parser's separate heap and gateway, native memory, buffers and Next overhead still counted against 512 MB. Neither the low CPU allocation nor memory fit is proven by Windows tests. Measure a small fixture end to end, including scheduling and analysis, and halt admissions if the service approaches its capacity. PostgreSQL storage needs headroom for indexes, WAL and analysis beyond selected source. Start with one small approved public repository and retain off-host backups.

Render's [database connection guide](https://render.com/docs/postgresql-creating-connecting) documents that private internal TLS uses self-signed certificates and does not support CA/hostname verification. For this deployment use the external full hostname direct connection with `sslmode=verify-full`, public CA verification and the database external IP allow list restricted to the app's [regional outbound ranges](https://render.com/docs/outbound-ip-addresses) and temporary owner migration/backup IP. These ranges are shared, so use restricted credentials and verify TLS rejection for an invalid host before accepting. Do not weaken verification or use a transaction pooler. If the external endpoint or restrictions fail, stop and seek separate approval to evaluate [Supabase Free](https://supabase.com/pricing) with its IPv4 [session pooler on port 5432](https://supabase.com/docs/guides/database/connecting-to-postgres), or direct IPv6 if reachable. Use verified certificate/hostname and CA, verify session lock retention and custom runtime-role connection. Supabase has 500 MB database size, 5 GB egress, potential inactivity pause, and no automatic backup. Disable [Data API](https://supabase.com/docs/guides/api/securing-your-api) and remove unintended API role grants. Review [backup guidance](https://supabase.com/docs/guides/platform/backups). Vercel Hobby's [function lifetime](https://vercel.com/docs/functions/limitations) does not support the long-lived worker without redesign.

## Intended release configuration

Compare the existing service with the [Blueprint](../render.yaml). It describes only the web service and tracks a branch. Pin the deployment manually to the reviewed commit.

| Dashboard setting | Required value |
| --- | --- |
| Region and runtime | Singapore, native Node.js, one Free web instance |
| Branch | `feat/m10-production-release` |
| Reviewed application revision | `8ecdaa1380be9cd9ade50804b58597a88593d43f` |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `node scripts/render-start.mjs` |
| Public gateway / private Next | `0.0.0.0:$PORT` (Render default 10000) / `127.0.0.1:3000` |
| HTTP health check | `/api/health` |
| Auto-deploy | Off |

| Environment variable | Required setting during acceptance |
| --- | --- |
| `NODE_VERSION`, `NODE_ENV` | `22.24.0`, `production` |
| `DATABASE_URL` | Direct external Render PostgreSQL connection as `repocompass_app` using the template below |
| `REPOCOMPASS_PUBLIC_ORIGIN` | Exact public HTTPS origin, no path or trailing slash |
| `REPOCOMPASS_OWNER_TOKEN` | Server-only bearer, never enter in a browser |
| `REPOCOMPASS_GATEWAY_PASSWORD` | Independent owner login secret |
| `GITHUB_TOKEN` | Optional, public read only, preferably omitted for a tiny fixture |
| `REPOCOMPASS_ALLOW_LOCAL_MUTATIONS`, `REPOCOMPASS_EXPLANATIONS_FAKE` | Unset |
| `REPOCOMPASS_EXPLANATIONS_PROVIDER`, `REPOCOMPASS_GROQ_FREE_TIER`, `GROQ_API_KEY` | Unset until separately authorized |

```text
postgresql://repocompass_app:<PERCENT_ENCODED_PASSWORD>@<FULL_EXTERNAL_RENDER_HOSTNAME>:5432/<DATABASE_NAME>?sslmode=verify-full
```

Use the full DNS name, Node's default trust and only the query parameter shown. Do not use the internal URL, an IP literal, an administrative login or extra TLS overrides. Generate each owner secret independently from 32 cryptographically random bytes encoded as 43 unpadded base64url characters. Use protected settings only. Keep values out of Git, chat, shell history, screenshots, build output and `NEXT_PUBLIC_` variables.

The [launcher](../scripts/render-start.mjs) checks the build ID, parser worker/core, TypeScript, port and [gateway configuration](../scripts/render-gateway.mjs) before spawning Next. It requires a canonical HTTPS origin, distinct valid secrets and a PostgreSQL URL with exactly one `sslmode=verify-full`. It rejects an `ssl` parameter and globally disabled certificate verification. Syntax checks cannot prove the target, role or certificate. The launcher withholds the gateway password and local mutation override from the child. The [package](../package.json) command `npm start` runs Next directly and bypasses the gateway.

## Owner deployment checklist

1. **Inspect before changing anything.** In Settings and Events, record the current branch, live commit, build/start commands, Node version, health path, region, plan and deploy policy without secrets. Verify the reviewed SHA is available on the intended GitHub branch and check the database expiry and allowances. Stop on unexplained drift or any billing requirement. Do not create duplicate resources.
2. **Arrange a maintenance window.** Obtain deployment and backup authorization. Disable automatic releases, pause submissions and inference, drain jobs and check the old worker. Confirm the existing protected backup and isolated restore evidence. Refresh backup as needed before transition; populated-data restoration and grant recreation remain separate checks. Reconcile `repocompass_runtime` in the initial provisioning record with `repocompass_app` in the later hardening record before entering credentials. Confirm migrations 0001–0003 and the committed [runtime matrix](DEPLOYMENT.md#runtime-database-privileges) from the owner's records. Do not replay migrations or grants.
3. **Restrict network access.** From the service's Connect → Outbound view copy all applicable Singapore outbound CIDRs to the database external access list. Allow only those ranges and a temporary narrow owner maintenance IP when necessary. Remove broad entries including `0.0.0.0/0` and remove the owner exception after maintenance. Shared outbound ranges cannot identify the application by themselves.
4. **Coordinate settings and code.** Keep the old service stopped or isolated if it could restart with a mixed configuration. Use [Save only](https://render.com/docs/configure-environment-variables) for environment changes. Check for inherited overrides and pending deployments before saving settings that may redeploy. Replace the administrative URL with the restricted external URL and apply the complete configuration above together. If the platform cannot prevent starting the wrong revision with these settings, stop and resolve the transition first.
5. **Deploy only after approval.** Use Manual Deploy → [Deploy a specific commit](https://render.com/docs/deploys#deploying-a-specific-commit). Verify Events, build and startup logs against the exact SHA, Node pin, parser assets and launcher. Keep the private listener inaccessible. Render can overlap revisions. Confirm the old process exits, releases the lock and leaves a single worker. The launcher polls worker readiness every five seconds and exits after prolonged failure (over 120 seconds initially or 360 seconds after readiness). It sends SIGTERM to Next with a 25-second forced-stop fallback.
6. **Verify hosted TLS and identity.** Require a separately approved private Linux check in the deployed runtime using its actual Node, locked driver and default trust. Check socket authorization and hostname, expected database and restricted session/current role, matching TLS in `pg_stat_ssl`, zero-row reads on all eight tables in a read-only transaction and clean close. Use only disposable targets and dummy credentials for negative CA/hostname controls. Free has no shell or one-off jobs. If a private check is unavailable, keep this gate open and agree a safe verification method. An authorized database-side observation of the worker's role and TLS can corroborate encryption but cannot prove client hostname validation. Never expose diagnostics publicly.
7. **Check HTTPS and health.** Expect 200 and no-store on `/api/health` (liveness), `/api/health/database` (SQL connectivity) and `/api/health/worker` (recent lock-owning worker readiness). Check HSTS, no exposed port 3000, global limits and safe logging. Only exact GET `/api/health` has a gateway Host exception. Health alone cannot establish verified TLS.
8. **Test the boundary before writes.** For POST on `/api/repositories` and `/api/repositories/{repositoryId}/explanations` send an empty JSON object (`{}`) with `Content-Type: application/json`. Expect 401 with exact Origin and no session, even with a dummy bearer. Missing or wrong Origin, cross-site metadata or mismatched Host should fail at the gateway with 403. An unsupported POST path returns 405. Check that public GET/HEAD works. The gateway drops caller credentials and forwarded identity and injects the bearer only on authenticated application POSTs. Next independently checks Host, Origin and authorization.
9. **Verify owner access.** Open `/owner-login` over the canonical HTTPS origin and enter only the gateway password. Verify a single Secure, HttpOnly, SameSite=Strict session. An authenticated `{}` repository submission must return 400 before admission or GitHub. Confirm rejection after sign-out via `/owner-logout`, 30-minute expiry and restart. Never capture the cookie or bearer in evidence.
10. **Accept one approved small public repository.** Sign in again, submit a fixture with an internal import and expect 202. Observe claim, indexing, analysis publication, graph edge, anonymous listing, source, Path/Source/Symbol search and durable quota accounting. Measure memory, CPU, storage and outbound usage. Check idle wake and controlled interruption on approved disposable work, previous snapshot retention and lock recovery. Stop at capacity or any integrity failure.
11. **Keep generation separate.** Only after hosted authorization, consent, durable quotas, free Groq and Inference APIs Zero Data Retention verification may the owner authorize the [live settings](DEPLOYMENT.md#owner-access-and-budgets) and a short citation check. Label prior recordings as historical evidence.

## Backup and rollback

On any failed gate, stop admissions and provider calls, isolate unsafe ingress and preserve the database, ledger and sanitized failure evidence. Render [rollback](https://render.com/docs/rollbacks) reuses the target deployment’s start command and service environment for that rollback, even if current dashboard settings differ. Never blindly restore direct Next startup or administrative credentials. Redeploy only a reviewed schema-compatible revision with the secure launcher and restricted settings, or stay offline. Repeat TLS, health, access and snapshot checks before reopening.

Before expiry and before host or schema changes, stop new owner writes and wait for jobs to settle. Use [manual logical backups](https://www.postgresql.org/docs/17/app-pgdump.html) from an authorized machine with a verified TLS connection and protected service profile:

```sh
pg_dump --format=custom --no-owner --no-acl --file=repocompass-demo.dump "service=repocompass_backup"
pg_restore --list repocompass-demo.dump
```

Store outside Git, protected and off host. Archive listing is preliminary. Restore into a separately authorized empty database using `pg_restore --exit-on-error --single-transaction --no-owner --no-acl` with a protected service profile, recreate grants, verify table/row counts, selected source and analysis, and ledger continuity. The restored ledger must preserve usage or expensive operations remain disabled for 24 hours after the last possible dispatch/submission. Stop writes before rolling back an app revision, preserve DB/ledger, and verify health and prior successful snapshot before reopening. Do not upgrade an expired database to a paid plan.
