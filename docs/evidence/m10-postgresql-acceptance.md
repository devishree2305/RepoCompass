# M10 PostgreSQL least-privilege acceptance

**December 19, 2026 · isolated Windows fixture · PostgreSQL 17.6**

The temporary harness used the application modules at `8ecdaa1380be9cd9ade50804b58597a88593d43f`, a fresh loopback cluster, two synthetic TypeScript files and separate administrator and runtime logins. The administrator applied migrations 0001–0003, granted the [runtime permissions](../DEPLOYMENT.md#runtime-database-privileges) and seeded one expired submission. The restricted login exercised the real persistence, analysis, search and evidence retrieval paths. No GitHub or provider requests were needed.

## 29 positive observations

The rows group related checks from one successful execution. The numbers identify observations, including operations reported together in the output. They do not increase the automated application test total.

| Observations | Verified behavior |
| --- | --- |
| 1–3 | Correct database and restricted session identity, verified TLS on both ends, effective table and column permissions. |
| 4–5 | Expired ledger entry removed, new reservations inserted and the third submission limited. |
| 6–7 | Dedicated worker acquired the advisory lock and excluded a second session. |
| 8–12 | Repository creation, metadata upsert, production admission and rejection of both active and already indexed submissions. |
| 13–16 | Claim and job transitions, two file inserts, retention of the prior successful snapshot after failure, metadata and tree exploration. |
| 17–20 | Stored source retrieval, analysis scheduling and claiming, internal import target locking, symbol and reference persistence. |
| 21–23 | Successful publication, one resolved graph edge, retry reset with cascading deletion of two symbols and one reference while retaining the published run. |
| 24–27 | Path, Source and Symbol searches returned the expected file. Explain retrieved symbol and dependency evidence for the published run. |
| 28–29 | Worker lock released and application pool closed. |

## Sanitized execution record

Original SHA-256 verified before preservation: `3BBA06C6D22D2D7F4A73BC5B96B220B05287826D07600828D0094E8AAD3D5405`. The digest covers the original output. This Markdown transcription replaces disposable database, role and cluster identifiers with labels and normalizes line endings. Each probe ran inside a rolled-back transaction and had to return PostgreSQL SQLSTATE `42501` (insufficient privilege). SQL below records attempted operations on the disposable fixture only.

```text
UTC 2026-12-19T07:17:32.7981738Z mode Run
PASS offline module exports (28), pg version and synthetic parser fixture. No SQL issued.
PASS port 56473 available
PASS new 17.6 cluster initialized with SCRAM-SHA-256
PASS isolated postmaster directory, loopback listener 127.0.0.1:56473
PASS target 17.6 127.0.0.1:56473 verified TLS TLSv1.3 postgres admin role, data directory and cluster identity
PASS target 17.6 127.0.0.1:56473 verified TLS TLSv1.3 [fixture database] admin role, data directory and cluster identity
PASS migrations 0001-0003, grants, synthetic ledger seed committed
PASS offline module exports (28), pg version and synthetic parser fixture. No SQL issued.
PASS restricted session/current user [runtime role] TLSv1.3 authorized, PG17 cluster [fixture cluster]
PASS CONNECT, TEMP, public USAGE, identity sequence USAGE only, no role memberships or elevated attributes
PASS ACL repositories SELECT,INSERT,UPDATE
PASS ACL indexing_jobs SELECT,INSERT,UPDATE
PASS ACL repository_files SELECT,INSERT UPDATE(is_entry_point) only
PASS ACL analysis_runs SELECT,INSERT,UPDATE
PASS ACL analysis_file_results SELECT,INSERT,DELETE
PASS ACL analysis_symbols SELECT,INSERT
PASS ACL analysis_references SELECT,INSERT
PASS ACL admission_events SELECT,INSERT,DELETE
PASS TLS, cluster, identity and privileges
PASS admission cleanup, insert and quota
PASS worker session lock and competing session
PASS repository insert, active-job denial, claim, snapshot persistence
PASS metadata upsert, failure and snapshot-pinned exploration
PASS application FOR KEY SHARE OF target observed and batch committed
PASS analysis scheduling, target lock, symbols, references and publication
Retry results/symbols/references 2 2 1 => 0 0 0
PASS retry reset and two cascading child deletions
PASS search path
PASS search source
PASS search symbol
PASS Path, Source, Symbol and Explain evidence
PROBE 1 PASS 42501 CREATE TABLE public.rc_forbidden(id integer)
PROBE 2 PASS 42501 CREATE SCHEMA rc_forbidden
PROBE 3 PASS 42501 ALTER TABLE public.analysis_symbols ADD COLUMN forbidden integer
PROBE 4 PASS 42501 DROP TABLE public.analysis_symbols
PROBE 5 PASS 42501 TRUNCATE public.analysis_symbols
PROBE 6 PASS 42501 DELETE FROM public.repositories
PROBE 7 PASS 42501 DELETE FROM public.indexing_jobs
PROBE 8 PASS 42501 DELETE FROM public.repository_files
PROBE 9 PASS 42501 DELETE FROM public.analysis_runs
PROBE 10 PASS 42501 UPDATE public.repository_files SET content=content
PROBE 11 PASS 42501 UPDATE public.repository_files SET path=path
PROBE 12 PASS 42501 UPDATE public.repository_files SET content_sha256=content_sha256
PROBE 13 PASS 42501 UPDATE public.repository_files SET indexing_job_id=indexing_job_id
PROBE 14 PASS 42501 UPDATE public.repository_files SET size_bytes=size_bytes
PROBE 15 PASS 42501 UPDATE public.analysis_symbols SET name=name
PROBE 16 PASS 42501 DELETE FROM public.analysis_symbols
PROBE 17 PASS 42501 UPDATE public.analysis_references SET kind=kind
PROBE 18 PASS 42501 DELETE FROM public.analysis_references
PROBE 19 PASS 42501 UPDATE public.analysis_file_results SET outcome=outcome
PROBE 20 PASS 42501 UPDATE public.admission_events SET units=units
PASS 20 permission denials (42501 only) and allowed flag update, all rolled back
PASS both original paths, source contents and SHA-256 hashes verified after probes
PASS worker advisory lock release
PASS disposable fixture acceptance and pool shutdown
PASS shutdown verified, postmaster.pid absent, TCP port 56473 free, data directory retained
```
