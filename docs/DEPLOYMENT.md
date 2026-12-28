# RepoCompass deployment and operations

RepoCompass runs the worker, API handlers and user interface in one persistent Next.js process behind a Node gateway. The [M10 deployment plan](M10_DEPLOYMENT_PLAN.md) tracks the single-instance pilot. On December 19, 2026 the owner confirmed the Render PostgreSQL permission commit and a read-only Windows TLS retest. December 20 [hosted functional acceptance](M10_HOSTED_ACCEPTANCE.md) confirmed healthy endpoints and successfully indexed ShopLedger public exploration, graph and search. The owner reported login, worker startup and bounded live Explain working. The reviewed hosted application revision is `ebbdb21662450e643983fbaa264024f2153cd667`. The documentation checkpoint `8382b992d8339260f66af624ccb2e23a98b0ec45` was delivered separately. The active configuration, Linux TLS/role identity and full operational acceptance still require verification.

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
- On Render, sign in at `/owner-login` with the separate gateway password. The owner-only form page uses `Referrer-Policy: strict-origin` so same-origin HTTPS form POSTs carry the canonical Origin. `no-referrer` would serialize their Origin as `null`. The gateway continues to reject missing, null, foreign and cross-site origins and to check the direct Host. Other response policies are unchanged. See [Fetch Origin serialization](https://fetch.spec.whatwg.org/#append-a-request-origin-header). The gateway removes caller credentials and injects the server bearer only for authenticated owner POSTs on the two approved routes. It preserves Origin and fetch metadata and sets a Secure, HttpOnly, SameSite=Strict session cookie. Never give the bearer to a browser or public client. Redact headers, bodies, query strings and upstream errors from logs.
- Without an owner gateway, browser access is read-only. Missing configuration disables mutations (503). Expect 401 for absent or invalid authorization and 403 for failed origin checks. After ten failed comparisons in a local minute window the app responds with 429 to failures. Valid credentials still work. Enforce real brute-force and read traffic limits at ingress. For local development alone, omit both settings and explicitly opt in with `REPOCOMPASS_ALLOW_LOCAL_MUTATIONS=true` and `npx next dev --hostname 127.0.0.1`. Never proxy or expose that port. HTTP headers cannot prove network locality.
- Production admission allows 2 submissions/minute and 12/24 hours before GitHub, 2 active jobs globally, 1 per repository and 12 retained attempts including failures. Stop at capacity for owner review. No automatic snapshot eviction. Allow headroom for 240 MiB nominal selected source plus PostgreSQL overhead, analysis, WAL, backups, parser memory and up to 1,000 blob requests per attempt. Verify actual free-tier storage, RAM, uptime, bandwidth and connection allowances before admitting hosted work.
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

### Windows verified TLS and database recovery

The owner confirmed Render Free PostgreSQL 17.12 in Singapore and applied migrations 0001–0003 with exit 0 each, verifying the eight tables and 31 indexes. Windows psql 19.0 could not resolve Render's internal hostname. The external hostname resolved, but certificate validation with `sslrootcert=system` failed. The owner combined official Let's Encrypt [ISRG Root X1 and X2 certificates](https://letsencrypt.org/certificates/) into a protected CA bundle outside the repository. Use a protected libpq service profile with the full external hostname, `sslmode=verify-full` and `sslrootcert=<LOCAL_CA_BUNDLE>`, entering the password interactively. TLS 1.3 and server-side SSL were verified; the later Windows Node check used default Node trust. Hosted Linux remains unverified.

The owner confirmed an initial empty-schema CUSTOM backup on December 18 and a fresh isolated restore on December 19. All eight tables, 31 indexes, eight validated foreign keys, one sequence and zero data rows matched; the sequence retained last_value 1 and is_called true. The archive omitted ownership and ACLs. Recreate and verify grants separately during disaster recovery and test a populated backup with snapshots and ledger continuity. See [owner evidence](EVIDENCE_PACK.md#m103-owner-provisioning-and-recovery).

### Runtime database privileges

The December 18 provisioning evidence names `repocompass_runtime`; the December 19 hardening evidence names `repocompass_app`. Confirm the actual role identity and matrix before configuring the hosted service. The later owner report verified this effective matrix for `repocompass_app` on Render PostgreSQL 17.12 after committing the removal of eight excess table privileges. Keep migration ownership separate. Require LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS and no memberships. Verify CONNECT, default TEMPORARY through PUBLIC, USAGE on schema `public` and USAGE on `public.admission_events_id_seq`. Deny database and schema CREATE and all table TRUNCATE. Check effective privileges through PUBLIC as well as direct grants.

| Table in public | SELECT | INSERT | UPDATE | DELETE |
| --- | --- | --- | --- | --- |
| `repositories` | Yes | Yes | Yes | No |
| `indexing_jobs` | Yes | Yes | Yes | No |
| `repository_files` | Yes | Yes | Only `is_entry_point` | No |
| `analysis_runs` | Yes | Yes | Yes | No |
| `analysis_file_results` | Yes | Yes | No | Yes |
| `analysis_symbols` | Yes | Yes | No | No |
| `analysis_references` | Yes | Yes | No | No |
| `admission_events` | Yes | Yes | No | Yes |

[Analysis persistence](../src/lib/analysis/persistence.ts) uses `FOR KEY SHARE OF target` when resolving internal imports. [PostgreSQL 17](https://www.postgresql.org/docs/17/sql-select.html) requires UPDATE on at least one column of the locked table. The flag grant permits a real flag change and leaves existing source, path and hash protected. INSERT still accepts new rows. On retry, deletion of file results cascades to symbols and references through [migration 0002](../db/migrations/0002_create_analysis_tables.sql). [Admission](../src/lib/db/admission.ts) inserts with the identity sequence and deletes expired reservations. Both DELETE grants apply to whole tables. Application predicates limit which rows are removed. A dedicated session must retain permission to acquire and release the worker advisory lock.

For a **fresh, separately approved database only**, after migrations 0001–0003 and review of PUBLIC defaults, the migration owner can provision the role below. Substitute the approved database identifier and set the password privately with interactive `\password repocompass_app`. Do not replay this on the committed Render target. Grants alone cannot remove pre-existing access.

```sql
CREATE ROLE repocompass_app LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOREPLICATION NOBYPASSRLS;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE "<DATABASE_NAME>" TO repocompass_app;
GRANT USAGE ON SCHEMA public TO repocompass_app;
GRANT SELECT, INSERT, UPDATE ON public.repositories, public.indexing_jobs,
  public.analysis_runs TO repocompass_app;
GRANT SELECT, INSERT ON public.repository_files, public.analysis_symbols,
  public.analysis_references TO repocompass_app;
GRANT UPDATE (is_entry_point) ON TABLE public.repository_files TO repocompass_app;
GRANT SELECT, INSERT, DELETE ON public.analysis_file_results,
  public.admission_events TO repocompass_app;
GRANT USAGE ON SEQUENCE public.admission_events_id_seq TO repocompass_app;
```

Verify the resulting matrix before use. Keep destructive probes and the integration suite confined to isolated fixtures. The [PostgreSQL 17.6 record](evidence/m10-postgresql-acceptance.md) contains 29 positive observations and 20 expected denials. The production retest verified authentication, TLS, identity and zero-row reads only.

### M13 populated upgrade, backup, verification and rollback

The [M13.5 rehearsal](M13_LOGIC_PERSISTENCE_PLAN.md#m135-final-backend-integration-and-populated-upgrade) uses synthetic populated V1 data and independently checks migration 0004, prior data/objects, the proposed restricted runtime and all logic read paths. The rehearsal is repeatable only against a newly provisioned isolated loopback `repocompass_upgrade_test` database with the two explicit restricted owner/runtime URLs. Run `node node_modules/vitest/vitest.mjs run --config vitest.upgrade.config.mts`. Do not point it at an existing application database. The existing CI PostgreSQL service and a separately initialized local PostgreSQL 19.0 cluster provide isolated acceptance; the rehearsal does not authorize production changes.

For a later separately approved production migration, record the exact accepted Git SHA, owner authorization, database identity, migration history, current PostgreSQL version, runtime role and capacity. Keep logic disabled; quiesce mutation admission and stop all workers/writers. Use version-compatible PostgreSQL client binaries and privately configured libpq services named `approved-target` (migration owner) and `isolated-restore` (new disposable restore target). Verify the services point to different authorized databases, confirm actual identities using `SELECT current_database(), current_user, current_setting('server_version');`, and confirm 0001–0003 are present and 0004 is outstanding. Never paste connection credentials into the shell history, logs or evidence. Store backup files in an owner-only, encrypted, access-controlled location outside Git.

1. Take the full custom archive and verify its SHA-256 and readable TOC before proceeding. Retain the existing database/role and effective grant inventory separately, since `pg_dump` does not back up cluster-wide roles. Use the approved backup directory as the working directory.

   ```sh
   pg_dump --dbname='service=approved-target' --format=custom --file=before-0004.dump
   sha256sum before-0004.dump > before-0004.dump.sha256
   sha256sum -c before-0004.dump.sha256
   pg_restore --list before-0004.dump > before-0004.toc
   ```

2. Confirm the restore service is a newly created empty disposable database. Validate the archive by restoring there with `pg_restore --dbname='service=isolated-restore' --exit-on-error --single-transaction --no-owner --no-acl before-0004.dump`. Compare original table counts, ordered row digests, source hashes, constraints, indexes and sequence state before authorizing the real migration. Reproduce required roles/ACLs separately in the isolated restore and verify effective privileges; owner and ACL differences are expected when using `--no-owner --no-acl`. Confirm V1 reads from the restore with approval for its isolated runtime. Preserve the verified backup and record the restore receipt.

3. With writers still stopped, capture original schema and row fingerprints before and after the migration using the same compatible client, database session settings and table order. Set `APPROVED_REPO` to the absolute path of the reviewed checkout, verify its `git -C "$APPROVED_REPO" rev-parse HEAD` against the recorded SHA, and verify the migration file's SHA-256. The following Bash commands write only schema metadata, counts and hashes to the protected working directory. The fixed restrict key is for comparing schema dumps that are never executed.

   ```sh
   set -euo pipefail
   export PGOPTIONS='-c timezone=UTC -c DateStyle=ISO,YMD'
   v1_tables=(repositories indexing_jobs repository_files analysis_runs analysis_file_results analysis_symbols analysis_references admission_events)
   capture_v1() {
     local phase="$1" table
     local args=()
     for table in "${v1_tables[@]}" admission_events_id_seq; do args+=(--table="public.$table"); done
     pg_dump --dbname='service=approved-target' --schema-only --restrict-key=RepoCompassSchemaCompare "${args[@]}" > "$phase.schema.sql"
     for table in "${v1_tables[@]}"; do
       printf '%s ' "$table"
       psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname='service=approved-target' --tuples-only --no-align --command="SELECT count(*) FROM public.$table"
       psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname='service=approved-target' --quiet --command="COPY (SELECT to_jsonb(t)::text FROM public.$table t ORDER BY id) TO STDOUT" | sha256sum
     done > "$phase.rows.sha256"
     psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname='service=approved-target' --tuples-only --no-align --command='SELECT last_value,is_called FROM public.admission_events_id_seq' > "$phase.sequence.txt"
   }
   capture_v1 pre
   # Only with recorded owner authorization and verified 0001–0003 history:
   psql --no-psqlrc --set=ON_ERROR_STOP=1 --single-transaction --dbname='service=approved-target' --file="$APPROVED_REPO/db/migrations/0004_create_logic_tables.sql"
   capture_v1 post
   cmp pre.schema.sql post.schema.sql
   cmp pre.rows.sha256 post.rows.sha256
   cmp pre.sequence.txt post.sequence.txt
   ```

   Verify the three logic tables, publication view with `security_invoker=true`, validated FKs, indexes and empty new tables before activation. Four new internal FK action triggers on the existing referenced tables are expected; original triggers and constraints must remain intact. Any unexpected fingerprint or metadata change blocks further action. Do not rerun 0004 automatically.

4. Only with a separate production grants approval, verify the actual runtime role, then apply precisely the M13 [proposed privilege matrix](M13_LOGIC_PERSISTENCE_PLAN.md#future-production-migration-and-role-requirements) in a reviewed transaction. Confirm effective table and column rights, PUBLIC/default permissions, absence of ownership, membership, schema/database CREATE and TRUNCATE, and `security_invoker` view access. Preserve V1 rights. Start the reviewed app with logic disabled, verify V1 health, existing snapshots, source and analysis reads, and retain the verification receipt. Logic profile activation and subsequent production usage require separate approval. Production backup/restore, migration execution, target runtime grants and activation have not been performed in M13.5.

If 0004 fails, its single transaction rolls back. Keep writers stopped, inspect sanitized failure and verify pre-migration objects and row fingerprints before any retry. If migration succeeded but application acceptance fails, disable `REPOCOMPASS_LOGIC_PROFILE`, stop the failed revision and use the last compatible approved app with existing V1 grants. Retain additive tables and data. A database restore is a separately authorized recovery decision: assess writes since the backup, preserve the failed database and its backup, restore the verified archive into a fresh database, re-establish the reviewed roles/ACLs, compare data/schema and verify V1/API readiness before switching the approved connection. Do not drop or overwrite the existing database as part of ordinary application rollback.

## Build and start

Use the [Render release settings](M10_RENDER_SETUP.md) and a clean checkout with the lockfile. The build requires no database credentials. Restrict build access to trusted code and avoid printing environment values. Verify migration state before starting.

```sh
npm ci --include=dev && npm run build
node scripts/render-start.mjs
```

Use the first line as the build command and the second as the start command. The [launcher](../scripts/render-start.mjs) checks assets and configuration, starts private Next on loopback and serves the gateway on Render's port. Direct `next start` or `npm start` bypasses these checks and the gateway. Never publish the private port.

Run the approved acceptance checks before opening pilot access. Never enable provider generation simply to establish basic deployment health.

## Liveness, readiness and worker recovery

| Endpoint | Healthy response | Unavailable response | Purpose |
| --- | --- | --- | --- |
| `/api/health` | `200` | Transport or process failure | Application liveness, independent of PostgreSQL and GitHub |
| `/api/health/database` | `200` | `503` | Independent SQL connectivity with a three-second pool connection timeout and one-second query read timeout |
| `/api/health/worker` | `200` | `503` | Recent advisory-lock ownership observed in the same Node process, after startup recovery |

All three probes return generic JSON with `Cache-Control: no-store`. They do not fetch GitHub or invoke a model. The worker endpoint reads in-process readiness and issues no SQL of its own. In production it requires a successful lock observation within ten seconds and a worker that has not begun shutting down or lost ownership. It is deliberately conservative if the worker's database connection is blocked. These health responses are independent checks. A successful liveness or database check alone cannot establish that indexing work will run.

For rollout, require all three endpoints healthy. The worker claims a dedicated PostgreSQL connection, acquires the session advisory lock, verifies ownership, recovers interrupted indexing and analysis, and begins lock observation before readiness can become healthy. During overlapping deployment, Next registration schedules bounded retries only on confirmed lock contention (at most 20 retries, five seconds after each unsuccessful attempt). The launcher retains its 120-second startup and 360-second runtime unready limits. SIGINT/SIGTERM cancel pending contention retries and stop any in-flight initialization. Lock-gated recovery can finish before releasing the session, without starting new claims. Initial database failures retain the supervised restart path. If an active worker loses its lock, it cancels active work and stops claiming; readiness becomes unavailable until supervised recovery. No runtime lock stealing or unverified recovery is permitted.

The deployment logs report fixed startup stage and reason categories. The original hosted worker failure did not identify its failing stage. Use the revised diagnostics during the authorized hosted retest. Never capture driver error text, connection details, tokens, request headers or database credentials.

| Log category | Check |
| --- | --- |
| `pool_configuration`, `postgres_connection` | Required runtime URL, correct external hostname and allowlist, trusted CA, database identity and restricted login. `certificate_verification_failed` or `tls_unavailable` requires correcting the verified TLS connection. `connection_timeout` or `network_unavailable` requires checking connectivity and service availability. |
| `advisory_lock`, `lock_verification` | Direct/session-preserving connection, one worker lock owner, and expected function privileges. A waiting message identifies contention before bounded retry. |
| `indexing_recovery`, `analysis_recovery` | Check expected migrations and effective runtime privileges. `permission_denied` or `schema_mismatch` requires comparing with the reviewed matrix and migration record. Analysis recovery remains best-effort except on lock loss. |
| `worker_initialization`, `readiness_lock_check` | Check previous stage, lock loss, connection stability and resource use. |
| Launcher `phase=startup` or `phase=runtime` | `worker_not_ready`, `unexpected_http_status` or `worker_probe_unreachable` reports why supervision restarted the service. |

A successful independent database health query establishes connectivity at the time queried. It does not establish that the dedicated worker obtained its lock or completed recovery. Keep all privileged and TLS checks intact while diagnosing failures.

Drain external writes before stopping the process. The worker has shutdown handlers that stop new claims and drain active jobs subject to job deadlines (indexing five minutes, analysis one minute). Platform shutdown deadlines can terminate the process earlier. The Render launcher sends SIGTERM to Next and escalates after 25 seconds. Next.js also handles termination and can exit after its HTTP cleanup before a longer worker job drains. Treat the full active-job drain as unverified and require controlled recovery acceptance; stop new submissions and wait for idle before routine rollout. Allow sufficient termination grace where possible and test the actual platform's signal handling, including termination through the Render launcher. After a forced termination, the advisory lock is released with the lost PostgreSQL session and the next lock owner recovers interrupted jobs/runs according to the existing worker rules. A previous successful snapshot remains readable; do not delete retained snapshots as a recovery action. Verify recovery on the actual host before release.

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
