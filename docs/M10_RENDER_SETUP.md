# Render free demonstration setup — M10.2

The owner selected Render Free Web Service and Render Free PostgreSQL for the hackathon window. This configuration is prepared for owner-assisted setup. Hosted acceptance, actual resource capacity and external TLS verification remain pending. No account or resource was created.

## Provider constraints

Render's [free tier](https://render.com/docs/free) and [compute plans](https://render.com/docs/compute-plans) list 512 MB RAM, 0.1 CPU, 750 running hours per workspace/month, idle suspension after 15 minutes without inbound requests, approximately one-minute wake-up, and ephemeral web storage. The free database has 1 GB storage, expires after 30 days, and has no managed backups. After expiry a free database is inaccessible; export before expiry. Read-only access resumes when the service wakes and the database remains available. An interrupted attempt may fail and require an explicit owner retry. Use the existing recovery logic and previous successful snapshot; do not run keepalive traffic. Leave the workspace on Hobby/Free without a payment method or paid add-ons. Render suspends free services or disables new builds when included bandwidth/build minutes are exhausted without payment. External database requests also count toward service-initiated traffic restrictions.

Render provides [native Node.js](https://render.com/docs/node-version), [a public managed HTTPS endpoint](https://render.com/docs/tls), and [a single public service port](https://render.com/docs/web-services). Use the checked-in native gateway with Next on private loopback. The launcher rejects missing or downgraded database TLS configuration. The 192 MiB application old-generation cap is a starting allowance, with the parser's separate heap and gateway, native memory, buffers and Next overhead still counted against 512 MB. Neither the low CPU allocation nor memory fit is proven by Windows tests. Measure a small fixture end to end, including scheduling and analysis, and halt admissions if the service approaches its capacity. PostgreSQL storage needs headroom for indexes, WAL and analysis beyond selected source. Start with one small approved public repository and retain off-host backups.

Render's [database connection guide](https://render.com/docs/postgresql-creating-connecting) documents that private internal TLS uses self-signed certificates and does not support CA/hostname verification. For this deployment use the external full hostname direct connection with `sslmode=verify-full`, public CA verification and the database external IP allow list restricted to the app's [regional outbound ranges](https://render.com/docs/outbound-ip-addresses) and temporary owner migration/backup IP. These ranges are shared, so use restricted credentials and verify TLS rejection for an invalid host before accepting. Do not weaken verification or use a transaction pooler. If the external endpoint or restrictions fail, use [Supabase Free](https://supabase.com/pricing) with its IPv4 [session pooler on port 5432](https://supabase.com/docs/guides/database/connecting-to-postgres), or direct IPv6 if reachable. Use verified certificate/hostname and CA, verify session lock retention and custom runtime-role connection. Supabase has 500 MB database size, 5 GB egress, potential inactivity pause, and no automatic backup. Disable [Data API](https://supabase.com/docs/guides/api/securing-your-api) and remove unintended API role grants. Review [backup guidance](https://supabase.com/docs/guides/platform/backups). Vercel Hobby's [function lifetime](https://vercel.com/docs/functions/limitations) does not support the long-lived worker without redesign.

## Owner dashboard steps (after approval)

1. Sign in to Render with the owner-controlled GitHub account. Verify Free/Hobby workspace and no billing method or paid trial. Select **New → PostgreSQL**. Choose Free, a supported PostgreSQL 17 major version if available, and a region shared with the web service. Record expiry. Stop if Free is unavailable.
2. Select **New → Web Service**, authorize access only to the intended repository, choose `feat/m10-production-release`, Native Node runtime, same region, and **Free**. Use the settings below or the [Blueprint](../render.yaml) as a reference. The Blueprint intentionally declares only the web service because the database requires manual TLS/grants before launch. Disable automatic deployments.

| Dashboard setting | Value |
| --- | --- |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `node scripts/render-start.mjs` |
| Runtime | Node.js, `NODE_VERSION=22.24.0` |
| Instance | Free, one instance |
| Gateway address | `0.0.0.0:$PORT` (Render defaults to 10000) |
| Next address | `127.0.0.1:3000` |
| HTTP health check | `/api/health` |
| Automatic deploy | Off |

3. Use the assigned service hostname as canonical HTTPS origin (no trailing slash). If the dashboard begins a first deployment before configuration is complete, it can fail closed. Do not enable paid resources to recover. Set the database allow list to the published service outbound CIDRs and owner IP for the preparation window.
4. Use the database administrator connection externally with verified TLS through a protected libpq service or password prompt. Apply 0001, 0002 and 0003 before starting the app, one transaction per migration with ON_ERROR_STOP as in [migration instructions](../db/migrations/README.md). Restrict runtime permissions using the following reviewed initial grant set **only in the newly approved deployment database**. The migration login retains ownership and DDL privileges.

```sql
CREATE ROLE repocompass_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO repocompass_runtime;
GRANT SELECT ON repositories, indexing_jobs, repository_files, analysis_runs,
  analysis_file_results, analysis_symbols, analysis_references, admission_events
  TO repocompass_runtime;
GRANT INSERT, UPDATE ON repositories, indexing_jobs, analysis_runs TO repocompass_runtime;
GRANT INSERT ON repository_files, analysis_file_results, analysis_symbols, analysis_references
  TO repocompass_runtime;
GRANT DELETE ON analysis_file_results TO repocompass_runtime;
GRANT INSERT, DELETE ON admission_events TO repocompass_runtime;
GRANT USAGE ON SEQUENCE admission_events_id_seq TO repocompass_runtime;
```

Set the login password using the interactive `\password repocompass_runtime` command, not SQL text or shell history. Grant CONNECT on the intended database if not inherited. Verify role has no DDL, ownership or unrelated access, and test each needed operation with disposable data. In Supabase additionally opt out of exposed tables and revoke unintended privileges on these application tables and sequence from API roles. Confirm the hosted role can acquire and hold a session advisory lock. Do not run the dedicated integration suite against the deployment database.

5. Configure runtime secrets in the web-service environment. Keep all values private. Generate two independent 32-byte cryptographically random base64url values using a password manager or trusted local generator; save privately and never paste into chat or Git.

| Environment variable | Value or purpose |
| --- | --- |
| `DATABASE_URL` | Restricted runtime direct external URL, `sslmode=verify-full`, CA trust verified |
| `REPOCOMPASS_PUBLIC_ORIGIN` | Assigned canonical `https://…onrender.com` URL |
| `REPOCOMPASS_OWNER_TOKEN` | Server-only 43-character random base64url bearer |
| `REPOCOMPASS_GATEWAY_PASSWORD` | Separate 43-character random base64url owner login credential |
| `NODE_ENV` | production |
| `GITHUB_TOKEN` | Optional public-read-only token, omit for tiny fixtures when possible |
| `REPOCOMPASS_ALLOW_LOCAL_MUTATIONS` | Unset |
| `REPOCOMPASS_EXPLANATIONS_PROVIDER`, `REPOCOMPASS_GROQ_FREE_TIER`, `GROQ_API_KEY`, `REPOCOMPASS_EXPLANATIONS_FAKE` | Unset during initial hosted acceptance |

For Supabase a mounted protected CA file may be required. Use the documented session-mode username for the restricted role, not the administrator username. Verify the actual connection in owner-approved private tests. Remove temporary owner IP when maintenance is complete. Render-managed external TLS or Supabase session TLS must pass verification in the installed `pg` driver.

6. Deploy the chosen commit manually, monitor logs without secrets, and confirm build/start. Runtime assets are checked before startup. Only the gateway binds the public port. Render's [health check](https://render.com/docs/health-checks) uses app liveness; separately test `/api/health/database` and `/api/health/worker`. Render [deploys](https://render.com/docs/deploys) can overlap processes and normally send SIGTERM with 30-second grace. Gateway forwards SIGTERM and forces its child to stop after 25 seconds; startup/lock loss monitored for prolonged unready states exits the service for supervision. Old worker may finish or release its advisory lock upon termination. Verify actual replacement, idle/wake and interrupted work on a tiny approved disposable attempt. Disable mutations during rollout. Do not assume framework shutdown completes active work.
7. Public users browse the service URL. An owner opens `/owner-login` on that same HTTPS host, enters the separate gateway password and receives a single short-lived Secure, HttpOnly, SameSite=Strict session cookie. Login expires after 30 minutes or process restart. Return to `/owner-login` to sign out. The gateway strips caller bearer, cookies and forwarded identity, enforces host/origin, bounded request/body/connection limits and authorizes only exact mutation routes. It injects the server bearer only on a verified session's POST. Test denial of forged bearer, wrong origin, direct port, missing session, expired session and unsupported routes before seeding. Test valid owner empty submission returns 400 before allowing one actual approved public repository. Verify public GET/Search and graph, and the prior successful snapshot after idle wake. The gateway uses global rate limits because remote IP trust is not established.
8. Only after owner confirms free Groq and Inference APIs Zero Data Retention, hosted authorization, consent and durable admission, authorize separate live checks. Set the three live-provider variables from the runbook while leaving fake unset. Exercise an approved short question and citation navigation. Public visitors can inspect the experience but cannot submit generation. Recorded earlier answers are identified as previous evidence.

## Backup and rollback

Before expiry and before host or schema changes, stop new owner writes and wait for jobs to settle. Use [manual logical backups](https://render.com/docs/postgresql-backups) from an authorized machine with a verified TLS connection and protected service profile:

```sh
pg_dump --format=custom --no-owner --no-acl --file=repocompass-demo.dump "service=repocompass_backup"
pg_restore --list repocompass-demo.dump
```

Store outside Git, protected and off host. Archive listing is preliminary. Restore into a separately authorized empty database using `pg_restore --exit-on-error --single-transaction --no-owner --no-acl` with a protected service profile, recreate grants, verify table/row counts, selected source and analysis, and ledger continuity. The restored ledger must preserve usage or expensive operations remain disabled for 24 hours after the last possible dispatch/submission. Stop writes before rolling back an app revision, preserve DB/ledger, and verify health and prior successful snapshot before reopening. Do not upgrade an expired database to a paid plan.
