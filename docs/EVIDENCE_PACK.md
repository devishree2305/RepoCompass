# RepoCompass Challenge Evidence Pack

This is the living record for the eight stages of the RepoCompass challenge. Add evidence as each activity happens; do not recreate the record retrospectively at the end. Keep this file free of credentials, tokens, and other secrets. Link to commits, pull requests, test output, review notes, deployment records, and automation artifacts where available.

## Project and scope

- **Project:** RepoCompass
- **Objective:** Help developers understand undocumented and unfamiliar repositories.
- **MVP:** Public GitHub ingestion; file and directory exploration; language and entry-point detection; JavaScript/TypeScript import and dependency mapping; search and indexing progress; evidence-grounded file and module explanations.
- **Approved stack:** Next.js, React, TypeScript, Node.js, PostgreSQL.
- **Runtime constraint:** The in-process indexing runner requires a persistent Node.js runtime.
- **Provider decision:** AI explanations use a replaceable provider interface; no provider is selected yet.
- **Challenge window:** One month.

## How to maintain this pack

- Add dated notes under the exact stage where the work belongs.
- Record prompts/tasks and Codex capabilities used while the work is fresh. Summarize prompts accurately; include full prompt text when needed to demonstrate the challenge process, excluding secrets.
- Record decisions and why they were made, plus links or paths to implementation evidence.
- Record tests and their actual outcomes, including failures and follow-up work.
- Capture reviews, deployment, and automation in the applicable stages as they happen.
- Use “Not applicable yet” when a category has no evidence; update it later rather than implying completion.
- Keep entries concise and link to durable artifacts where possible.

## Stage 1 — Understand

### Objective

Establish the problem, intended users, repository-understanding workflow, constraints, and success criteria.

### Evidence log

| Date | Prompt / task | Codex capabilities used | Findings and decisions | Evidence / links |
|---|---|---|---|---|
| 2026-12-02 | Define RepoCompass as a tool for understanding undocumented and unfamiliar repositories; identify Repository Understanding as the first feature. Refine the proposal to fit the one-month challenge. | Conversational product analysis and planning. | Focus on public GitHub repositories and an achievable Repository Understanding MVP. Support JavaScript and TypeScript first; keep execution-flow tracing, architecture diagrams, characterization-test assistance, and bug investigation as future directions. | User's initial project brief and approved MVP refinements recorded in the project and scope section above. |

### Implementation, tests, reviews, deployment, automation

No application implementation or tests yet. Record later user research or validation evidence here if it informs understanding. Deployment and automation are not applicable at this stage so far.

## Stage 2 — Plan

### Objective

Turn the approved scope into architecture, milestones, constraints, and a reviewable implementation plan.

### Evidence log

| Date | Prompt / task | Codex capabilities used | Findings and decisions | Evidence / links |
|---|---|---|---|---|
| 2026-12-02 | Inspect the empty workspace and propose the initial stack, architecture, MVP, folder structure, and milestones. Incorporate the user's one-month scope refinements and final clarifications; prepare the four requested documentation files before application work. | Workspace inspection, product and architecture planning, and documentation drafting. | Approved Next.js/React/TypeScript/Node.js/PostgreSQL stack; one application and one database; persistent Node.js runtime for the in-process runner; JavaScript/TypeScript analyzer interface; replaceable AI explanation provider interface with no provider selected; defer Redis, BullMQ, pgvector, and out-of-scope features. | `AGENTS.md`; `docs/ARCHITECTURE.md`; `docs/IMPLEMENTATION_PLAN.md`; this evidence pack. No application features have been implemented. |

### Open questions and risks

- Select concrete ingestion limits and the initial JavaScript/TypeScript parser approach during implementation planning.
- Select a persistent hosting environment during Ship planning; do not assume serverless execution for the in-process runner.
- Choose an AI provider only when product or operational needs require one.

## Stage 3 — Build

### Objective

Implement the approved repository-understanding capabilities while keeping the analyzer and explanation provider replaceable.

### Evidence log

| Date | Prompt / task | Codex capabilities used | Decisions | Implementation evidence / links |
|---|---|---|---|---|
| 2026-12-02 | Scaffold the initial TypeScript Next.js app with a homepage, Node.js health endpoint, linting, a basic test, and PostgreSQL readiness without implementing a database, ingestion, or analysis. | Workspace inspection, official Next.js documentation review, code and configuration authoring, dependency installation, and local command execution. | Used Next.js 16.5.0, React 19.3.1, TypeScript 5.9.3, Node.js 22.12+ runtime target, ESLint 10.16.0 with the Next.js flat config, and Vitest 5.1.2 with Vite 8.4.1. Kept PostgreSQL to a `DATABASE_URL` example only; no driver or database code. Explicitly set the health route runtime to Node.js and documented persistent Node.js production hosting (`next start`). | `package.json`, `package-lock.json`, `src/app/`, `eslint.config.mjs`, `vitest.config.mts`, `next.config.ts`, `tsconfig.json`, `.nvmrc`, `.env.example`, `.gitignore`, and `README.md`. |
| 2026-12-03 | Implement the approved PostgreSQL connectivity milestone with a reusable pool, a safe database health route, mocked tests, and local setup documentation. | Installed Next.js guidance review, TypeScript/route implementation, npm dependency installation, test and build execution, and environment-safe configuration inspection. | Added `pg` and `@types/pg` 8.23.1; use only `DATABASE_URL`, a lazy shared pool (max 5, 3-second connection timeout), Node.js runtime, read-only `SELECT 1`, and generic responses. `npm install` succeeded, emitted the known ESLint 10 peer override warnings, and reported 0 vulnerabilities. No schema/table or migration runner was added. | `src/lib/db/pool.ts`, `src/app/api/health/database/route.ts`, `src/app/api/health/database/route.test.ts`, updated `package.json`/`package-lock.json`, `.env.example`, `README.md`, `AGENTS.md`, and `docs/ARCHITECTURE.md`. The first live check was blocked because `.env.local` and process `DATABASE_URL` were absent. After the user configured `.env.local`, its presence and Git ignore status were confirmed without inspecting its contents, and a production HTTP request successfully ran `SELECT 1` and returned the generic available response. The agent did not display or manually inspect credentials; Next.js loaded the ignored file at runtime for the connection check. |
| 2026-12-03 | Implement the approved initial PostgreSQL schema and migration documentation; do not apply it to the database or implement ingestion. | Project-document review, SQL authoring, and architecture/evidence documentation updates. | Added an ordered SQL migration for repositories, job-scoped file snapshots, and indexing jobs. UUIDs are app-generated; job and file foreign keys cascade; one active job per repository is enforced with a partial unique index. Failed job file records are retained, and only successful jobs may be used for active-snapshot reads. | `db/migrations/0001_create_repository_index_tables.sql`, `db/migrations/README.md`, and updated `docs/ARCHITECTURE.md`. Migration execution and database changes were not performed. |
| 2026-12-03 | Implement the first GitHub ingestion milestone: strict repository URL/ref parsing and a testable read-only REST client for metadata, commit resolution, and recursive trees. | Project and installed Next.js documentation review, TypeScript implementation, injected-fetch tests, and local validation commands. | Used Node's built-in `fetch` and fixed `api.github.com` URLs; refused redirects; bounded request and ref lengths; returned sanitized typed errors and rate-limit retry timing; rejected malformed and truncated trees. No file content download, job, database write, route, or ingestion workflow was implemented. | `src/lib/github/repository-url.ts`, `src/lib/github/client.ts`, and their adjacent Vitest files. See Stage 4 for actual check results. |
| 2026-12-03 | Implement transactional persistence for repository metadata and queued indexing-job creation without routes or worker behavior. | Migration/code inspection, PostgreSQL query authoring, mocked transaction tests, and local validation commands. | Upsert repository metadata by GitHub ID, derive lowercase canonical names, then insert a queued job with requested ref, resolved commit SHA, null total, and zero processed files on one transaction client. Map only the existing active-job partial-index conflict to `already_active`; sanitize all other database failures. No files are inserted and no job is transitioned to running. | `src/lib/repositories/persistence.ts`, `src/lib/indexing/persistence.ts`, and `src/lib/indexing/persistence.test.ts`. |
| 2026-12-03 | Harden the persistence boundary and test rollback/disposal and canonical-name constraint failures. | Code and migration inspection, type-safe validation changes, mocked PoolClient tests, and local validation commands. | Reject non-positive or unsafe GitHub IDs before obtaining a pool connection; the repository upsert boundary also guards IDs. Preserve decimal-string binding for valid safe IDs. Verify a rollback failure causes `release(true)`, and that canonical-name uniqueness conflicts remain generic database failures rather than active-job conflicts. No schema or architecture change. | Updated `src/lib/repositories/persistence.ts`, `src/lib/indexing/persistence.ts`, and `src/lib/indexing/persistence.test.ts`. |
| 2026-12-04 | Implement Milestone 3.1 secure file selection and bounded GitHub blob retrieval; do not add the worker or persistence lifecycle. | Project and installed Next.js guidance review, TypeScript implementation, mocked-fetch/Vitest tests, and documentation updates. | Added configurable selection limits (defaults: 10,000 tree entries, 1,000 blobs, 256 KiB/file, 20 MiB aggregate); per-file oversize is counted as exclusion while tree/file-count/aggregate/malformed-tree failures reject the selection. Reject unsafe paths, symlinks, submodules, common generated/dependency/binary paths, secret-oriented filenames, invalid UTF-8, binary controls, and known secret patterns. Hash accepted original bytes with SHA-256. Extend the fixed-host GitHub client with bounded streaming JSON bodies, blob-by-SHA retrieval, strict base64/metadata checks, timeout, redirect rejection, and sanitized errors. No schema, worker, API route, or dependency change. | `src/lib/indexing/file-selection.ts`, `src/lib/indexing/file-selection.test.ts`, updated `src/lib/github/client.ts` and `src/lib/github/client.test.ts`, plus updated architecture, plan, and evidence documentation. |
| 2026-12-05 | Review the complete Milestone 3 worker and prepare opt-in PostgreSQL integration tests; do not connect to a database or run the integration suite. | Source/schema/test review, focused mocked regression tests, documentation and test-harness authoring. | Confirmed stale-write risk: lifecycle writes could use a separate pooled connection from the advisory-lock-owning session, so a delayed worker could write after losing its lock. Worker claims, repository reads, progress, batch persistence, success, and failure now use the dedicated lock client; detected lock loss aborts work and leaves the running job for recovery. Added tests for lock client lifecycle and lock-loss-safe behavior. Added an opt-in integration config and suite for actual advisory locks, `SKIP LOCKED`/concurrent claims, rollback, lifecycle transitions/progress, recovery, and snapshot preservation. The suite requires a URL for exactly `repocompass_test`, does not load `.env.local` or fall back to `DATABASE_URL`, and checks the connected database/tables before test cases. | `src/lib/indexing/worker-lock.ts` and tests; worker/lifecycle connection reuse and tests; `src/lib/db/integration-test-database.ts` and tests; `vitest.integration.config.mts`; `tests/integration/postgres/indexing-lifecycle.integration.test.ts`; database migration README; updated README and architecture. Integration suite remains unexecuted by instruction. |
| 2026-12-06 | Finalize Milestone 3 and ship the repository indexing worker after user-run live integration verification. | Codex source review, documentation updates, default local validation, staged-diff review, Git commit and push; PostgreSQL integration execution was performed manually by the user. | User reports creating the dedicated PostgreSQL 19 `repocompass_test` database and restricted role, applying the existing migration, passing all six integration tests in 1.12 seconds, confirming development database row counts stayed 0/0/0, and clearing the test URL from the environment. This manual evidence is distinct from Codex-run default tests. No startup-delay diagnosis is claimed. | Integration details recorded in Stage 4; source delivery and commit/push details will be recorded in Stage 7 after Git confirms them. |
| 2026-12-04 | Implement Milestone 3.2 database job-lifecycle operations; do not implement worker orchestration or lock acquisition. | Source/schema review, TypeScript and parameterized SQL authoring, mocked PoolClient tests, and local validation attempts. | Added atomic queued-job claims with `FOR UPDATE SKIP LOCKED`; guarded queued-to-running and running-to-terminal transitions; one-time file totals; transactional parameterized file batches and progress updates; fixed safe failure messages; and interrupted-running-job recovery that requires an already-acquired lock session and runs on that session. No schema or dependency change. Review also found that default `TextDecoder` behavior stripped a UTF-8 BOM while hashing the original bytes; configured BOM preservation and added a regression test so stored text re-encodes to the hashed bytes. | `src/lib/indexing/lifecycle.ts`, `src/lib/indexing/lifecycle.test.ts`, and the Milestone 3.1 BOM correction in `src/lib/indexing/file-selection.ts` and its tests. The initial command-runner validation attempt was interrupted by an environment setup error; recovery validation results are recorded in Stage 4 when rerun. |
| 2026-12-05 | Implement Milestone 3.3 bounded single-process worker orchestration and Next.js startup integration. | Installed Next.js instrumentation guidance review, TypeScript implementation, mocked PostgreSQL/GitHub orchestration tests, and local validation. | Worker startup takes a dedicated-session two-key advisory lock before interrupted-job recovery; process initialization is idempotent. It polls and atomically claims jobs, re-resolves the stored commit SHA, fetches the recursive tree and selected blobs, applies existing content screening and bounds, persists accepted files with progress in transactional batches, and completes only after all selected files have been counted. Blob concurrency is capped at four and job duration at five minutes. Lock loss aborts active API requests and stops claims; SIGINT/SIGTERM stop new claims and drain the active job before unlock/release. The instrumentation hook dynamically starts only in the Node.js server runtime and skips tests/builds. No schema or dependency change. | `src/lib/indexing/worker.ts`, `src/lib/indexing/worker.test.ts`, `src/instrumentation.ts`, `src/instrumentation.test.ts`, and caller-signal support in `src/lib/github/client.ts` with tests. |
| 2026-12-06 | Implement Milestone 4.1 repository submission API. | Installed Next.js Route Handler documentation review, TypeScript implementation, injected dependency tests, URL/ref validation tests, and documentation updates. | Implemented `POST /api/repositories` only. Strict JSON is streamed with a 4 KiB cap; unexpected fields/media types/invalid UTF-8 are rejected; browser Origin and Fetch Metadata are checked; Git refs follow restrictive Git ref-name rules. A process-local global token bucket permits burst 10 and refills at 10/minute without trusting forwarded IP headers. Public repository metadata is fetched, active jobs are looked up by stable GitHub ID before commit resolution, and the existing transactional persistence/partial unique index handles races. Responses are `202` with queued job/progress/commit/status URL/Location or sanitized mapped errors. No GET API, UI, schema, dependency, PostgreSQL connection, or real GitHub request was added. | `src/app/api/repositories/route.ts`, `src/lib/repositories/submission.ts` and tests, `src/lib/indexing/queries.ts`, updated Git ref parser and tests, README, architecture, implementation plan, and this Evidence Pack. |
| 2026-12-06 | Implement Milestone 4.2 repository and indexing-job read APIs. | Installed Next.js Route Handler guide review, query/route implementation, mocked Vitest tests, opt-in PostgreSQL integration-test authoring, and documentation updates. | Added repository listing/details, repository indexing history, active-job summaries, and job status/progress. Use narrow parameterized SQL, explicit public response maps, UUID and pagination validation, default-20/max-50 keyset pages, and UTC six-digit timestamp cursors to preserve PostgreSQL precision. Latest successful snapshot is selected independently of newer active/failed attempts; content and raw database diagnostics are excluded. All API outcomes are no-store. The existing POST status URL now resolves. No migration, dependency, UI, DB connection, live integration execution, or GitHub request. | Route/query modules and tests under `src/app/api`, `src/lib/api`, `src/lib/indexing`, and `src/lib/repositories`; opt-in read-query integration cases in `tests/integration/postgres/indexing-lifecycle.integration.test.ts`. |

#### Build commands and outcomes

- `node --version` → `v22.17.0`; `npm --version` → `10.9.2`.
- `npm view next version`, `npm view react version`, `npm view eslint-config-next version`, `npm view vitest version`, and follow-up peer/version queries were used to confirm package versions and compatibility.
- `npm install` emitted peer override warnings and did not make observable progress for several minutes; it was interrupted. `npm install --legacy-peer-deps --no-audit --no-fund` then completed and created the lockfile. The first Vitest run showed Vite was missing; Vite was added as Vitest's required peer and the install command was rerun successfully.
- Renamed the test configuration from `vitest.config.ts` to `vitest.config.mts` after the initial passing test run reported a Vite config-loader warning. `npm prune --legacy-peer-deps --no-audit --no-fund` completed; `npm ls --depth=0` lists three extraneous optional/transitive artifacts (`@emnapi/runtime`, `@img/sharp-wasm32`, and `tslib`) in the local install tree, not declared app dependencies.
- No repository ingestion workflow, analyzer, or AI provider was implemented in these scaffold and connectivity milestones. PostgreSQL connectivity was implemented and successfully verified with a live read-only `SELECT 1` check. The initial schema migration is version-controlled; it was not applied during its authoring session, and the user subsequently reported applying and verifying it locally. This GitHub client milestone retrieves only public metadata, commits, and trees; it does not download source files or persist indexing jobs.

### Build notes

- Record changed components, data migrations, analyzer support, and meaningful tradeoffs as they happen.
- Record deviations from the MVP and link to approval or rationale.

## Stage 4 — Test

### Objective

Show that ingestion, analysis, exploration, search, progress reporting, and evidence references work for the supported scope.

### Evidence log

| Date | Prompt / task | Codex capabilities used | Checks and results | Follow-up / links |
|---|---|---|---|---|
| 2026-12-02 | Run scaffold lint, unit, type, production build, and HTTP smoke checks. | Local shell execution and test output inspection. | Final `npm run lint` passed. Final `npm test` passed: 1 test file and 1 test passed, without the earlier config-loader warning. Final `npm run typecheck` passed. `npm run build` passed; Next.js generated `/` and `/api/health` routes. A local production-server GET to `/api/health` returned `{"status":"ok","service":"repocompass"}`. | The first test attempt failed because Vitest's required Vite peer was not installed; added Vite and reran successfully. Renamed the config to `.mts` to remove the warning. The first attempted server invocation with forwarded flags failed due PowerShell argument forwarding; starting with `PORT=3017` and `HOSTNAME=127.0.0.1` set in PowerShell worked. Next.js changed `jsx` in `tsconfig.json` to `react-jsx` during build as required by its TypeScript setup. Generated `*.tsbuildinfo` files are ignored. |
| 2026-12-03 | Validate the PostgreSQL connectivity milestone with automated mocks and the configured local PostgreSQL server. | ESLint, Vitest, TypeScript, Next.js production build, local HTTP requests, and metadata-only Git ignore checks. | `npm run lint` passed. `npm test` passed: 2 files, 3 tests. `npm run typecheck` passed. `npm run build` passed and lists `/api/health/database` as a dynamic Node route. The initial HTTP smoke check without `DATABASE_URL` returned the generic 503 response and made no connection. After `.env.local` was configured, the production HTTP GET returned 200 with `{"status":"ok","database":"available"}`; the handler executed read-only `SELECT 1 AS connected`. `.env.local` exists and is ignored by `.gitignore`; its contents were not displayed or manually inspected. Next.js loaded it at runtime for the connection check. | Live connectivity is confirmed. Automated tests still mock the pool and need no database. No database table or schema was created. |
| 2026-12-06 | Validate Milestone 4.2 repository and indexing-job read APIs. | Vitest, ESLint, TypeScript, production build, source review, and command-scoped Git whitespace check. | `npm test` passed with 19 files and 246 tests; `npm run lint`, `npm run typecheck`, `npm run build`, and `git diff --check` passed. The production build listed all four dynamic read routes plus the submission route. Next.js build output indicated automatic `.env.local` environment loading; no file contents were manually accessed or printed. No live integration suite, database connection, or GitHub request was made. | Opt-in PostgreSQL query integration cases were added but not executed. Git emitted only LF-to-CRLF advisory warnings during `git diff --check`. |
| 2026-12-06 | Final Codex validation for Milestone 4.4. | Local Vitest, ESLint, TypeScript, Next.js production build, command-scoped Git diff check. | `npm test`: 19 files, 246 tests passed. `npm run lint`, `npm run typecheck`, `npm run build`, and `git diff --check` all exited successfully. Build output lists the submission route and all four read routes. The build tool reported automatic `.env.local` environment loading; the file was not manually accessed or displayed. | No live database/integration or GitHub calls were made by Codex. Git emitted only LF-to-CRLF advisory warnings. |
| 2026-12-06 | Record Milestone 4.4 live verification provided by the user. | User-run PostgreSQL 19 integration suite and local production-server HTTP smoke checks; results transcribed into project evidence by Codex. | The user reports all 8 live PostgreSQL integration tests passed in 1.56 seconds. Test and development databases each began with 0 repositories, 0 jobs, and 0 files. A production-mode server was started against `repocompass_test` at `127.0.0.1:3001`; `/api/health` and `/api/health/database` passed. Against public `octocat/Hello-World`, default branch `master`, the user reports all five submission/list/detail/history/status API operations returned successful responses. Commit `7fd1a60b01f91b314f59955a4e4d4e80d8edf11d`; repository UUID `a9934559-9dc4-4a70-920b-6b2b2a5d3072`; job UUID `701a9e19-9dc4-4588-a990-d48838755e08`. The job was initially `queued`, then `succeeded`; progress was 1/1 and 100%, error `null`, with approximately 1.073 seconds worker duration. The user reports one persisted file row: `README`, type `documentation`, size 13 bytes. Repository listing/details showed the latest successful snapshot and history returned the succeeded job. Final reported counts: test DB 1 repository/1 job/1 file; development DB 0/0/0. | This is user-reported live evidence, not a Codex-run integration or network test. No independent file-content/hash verification, HTTP-header verification, or multi-file indexing verification is claimed. No credentials were recorded. |

#### Test and verification commands

```text
npm run lint
npm test
npm run typecheck
npm run build
npm install
git check-ignore -v --no-index .env.local
node -e "fetch('http://127.0.0.1:3017/api/health/database').then(async r => { console.log('HTTP', r.status); console.log(await r.text()); })"
$env:PORT='3018'; $env:HOSTNAME='127.0.0.1'; npm run start
node -e "fetch('http://127.0.0.1:3018/api/health/database').then(async r => { const body = await r.text(); console.log('HTTP', r.status); console.log(body); if (r.status !== 200) process.exitCode = 1; })"
Move-Item -LiteralPath vitest.config.ts -Destination vitest.config.mts
npm prune --legacy-peer-deps --no-audit --no-fund
$env:PORT='3017'; $env:HOSTNAME='127.0.0.1'; npm run start
Invoke-RestMethod -Uri 'http://127.0.0.1:3017/api/health' -Method Get
```

The production server was stopped after the local HTTP check. The database health endpoint verified connectivity with read-only `SELECT 1`; persistence unit tests remain mocked, and no live persistence constraint or concurrency tests have been run.

### Coverage notes

Record representative repositories and languages, expected versus observed results, failures, and known gaps. Do not claim a check passed unless it was run and its result was observed.

| Date | Prompt / task | Codex capabilities used | Checks and results | Follow-up / links |
|---|---|---|---|---|
| 2026-12-03 | Validate the GitHub URL parser and REST client. | Focused Vitest, full Vitest suite, ESLint, TypeScript, and Next.js production build. | `npm test -- src/lib/github/repository-url.test.ts src/lib/github/client.test.ts` passed: 2 files, 47 tests. `npm test` passed: 4 files, 50 tests. `npm run lint`, `npm run typecheck`, and `npm run build` passed. Coverage includes URL manipulation, `.git`, refs, fixed API host, metadata and missing refs, tree parsing/truncation, rate limits, redirect rejection, timeout during fetch and body read, malformed responses, network errors, and upstream 5xx. | No database or external GitHub request was made; all GitHub calls were mocked. |

- 2026-12-03: `npm test -- src/lib/indexing/persistence.test.ts` passed (1 file, 6 tests); `npm test` passed (5 files, 56 tests); `npm run lint`, `npm run typecheck`, and `npm run build` passed. Persistence tests use a mocked transaction client; no database connection was made. Coverage includes repository insert/upsert, normalized canonical names, queued job values, parameterized SQL, active-index conflict rollback, generic database error sanitization, and rollback after job insertion failure.
- 2026-12-03: After persistence hardening, `npm test -- src/lib/indexing/persistence.test.ts` passed (1 file, 17 tests); `npm test` passed (5 files, 67 tests); `npm run lint`, `npm run typecheck`, and `npm run build` passed. New cases cover zero, negative, fractional, NaN, infinite, and unsafe IDs before connection; exact decimal-string binding at `Number.MAX_SAFE_INTEGER`; rollback failure with client discard; and canonical-name uniqueness conflict rollback. The tests remain mocked and do not prove live PostgreSQL constraint or concurrency behavior.
- 2026-12-04: For Milestone 3.1, focused `npm test -- src/lib/indexing/file-selection.test.ts src/lib/github/client.test.ts` passed (2 files, 75 tests); final `npm test` passed (6 files, 127 tests). `npm run lint`, `npm run typecheck`, `npm run build`, and `git diff --check` passed. Added coverage for path traversal and unsafe paths, classification/language mapping, file exclusions, exact and exceeded selection limits, UTF-8/binary/secret checks, raw-byte SHA-256, bounded blob response bodies, strict base64, redirect/rate-limit/timeout/malformed-response behavior. Network calls are mocked; no database or real GitHub request was made.
- 2026-12-04: During Milestone 3.2, manual PowerShell verification reported 149 tests passing across 7 files; ESLint then reported `@typescript-eslint/no-empty-object-type` for an empty extending interface in `src/lib/indexing/lifecycle.ts`. The automated command runner failed to start (`helper_unknown_error: setup refresh had errors`), so the requested post-fix checks were interrupted. The execution environment later recovered; the issue was corrected to a type alias and all required checks were rerun on 2026-12-05. See Stage 4 for those results.

- 2026-12-05: Resume and complete Milestone 3.2 validation after the command-runner interruption. `npm test` passed: 7 files, 149 tests. `npm run lint`, `npm run typecheck`, `npm run build`, and `git diff --check` passed. The production build completed and listed the existing homepage and health routes. The lint error was the empty extending interface and was fixed with a type alias without changing runtime behavior. No PostgreSQL connection or real GitHub API request was made; lifecycle tests use mocked PostgreSQL clients.

- 2026-12-05: Milestone 3.3 worker validation: `npm test` passed (9 files, 167 tests); `npm run lint`, `npm run typecheck`, and `npm run build` passed. The build lists the existing homepage and health routes; instrumentation is guarded so the runner does not start during tests or production builds. Worker tests mock PostgreSQL and GitHub interactions and cover advisory-lock acquisition/denial/loss, startup recovery ordering/failure, duplicate initialization, pinned commits, selection and content filtering, progress/batches, fetch concurrency, deadline, sanitized failures, partial persistence, graceful shutdown, caller cancellation, and runtime gating. No real GitHub request or PostgreSQL connection was made. `git diff --check` exited 0 after this documentation update; Git printed only line-ending conversion warnings.
- 2026-12-05: Milestone 3.4 review found and corrected the stale-worker write gap by pinning lifecycle DB operations to the advisory-lock session. Added mocked lock-helper regressions and an opt-in PostgreSQL integration suite/config; the integration suite was not run and no database connection was made. Default test, lint, typecheck, production build, and diff-check outcomes are recorded after execution below.
- 2026-12-05: Milestone 3.4 validation: `npm test` passed (11 files, 177 tests), `npm run lint` passed with no warnings, `npm run typecheck` passed, `npm run build` passed, and `git diff --check` exited 0 (Git emitted only LF-to-CRLF advisory warnings). The opt-in PostgreSQL integration suite was not run and no database query was issued. The Next.js build output indicated that it automatically loaded the ignored `.env.local`; its contents were not displayed or manually inspected. Instrumentation remained disabled for the production build, so the worker did not start.
- 2026-12-06: **Manual PostgreSQL integration evidence (reported by the user):** on the installed PostgreSQL 19 instance, the user created the dedicated `repocompass_test` database and restricted test role, applied `0001_create_repository_index_tables.sql`, verified all three tables, and manually ran `npm run test:integration`; all six tests passed in 1.12 seconds. Development database row counts were 0 repositories, 0 indexing jobs, and 0 files both before and after. The integration URL environment variable was cleared afterward. Codex did not rerun the live suite or connect to PostgreSQL. The default unit test suite and static/build checks are validated separately by Codex below.
- 2026-12-06: **Codex default validation:** `npm test` passed (11 files, 177 tests); `npm run lint`, `npm run typecheck`, `npm run build`, and `git diff --check` passed. The live integration suite was not rerun. Next.js build output reported that it loaded `.env.local` automatically; Codex did not inspect or print its contents, no database connection was made, and the production-build instrumentation guard prevented worker startup. Git reported only LF-to-CRLF advisory warnings during diff checks.
- 2026-12-06: **Milestone 4.1 Codex validation:** `npm test` passed (12 files, 217 tests); `npm run typecheck` and `npm run build` passed, and `git diff --check` exited 0 with only Git line-ending advisory warnings. The first lint run found one unused type import in the new test; after removing it, `npm run lint` passed with no warnings. Build output listed `/api/repositories`. No PostgreSQL connection or real GitHub API call was made. Next.js reported automatic loading of ignored `.env.local` during build; its contents were not manually inspected or displayed, and the build-phase instrumentation guard did not start the worker.

## Stage 5 — Review

### Objective

Review implementation quality, security boundaries, reliability, usability, and alignment with the one-month MVP.

### Evidence log

| Date | Review scope / prompt | Codex capabilities or reviewers | Findings by priority | Resolutions / links |
|---|---|---|---|---|
| 2026-12-03 | Review the initial scaffold, lockfile consistency, ignore and environment files, setup instructions, app routes, test/tooling configuration, TypeScript/Next.js/ESLint configuration, and Stage 3 evidence; investigate the three reported extraneous packages. | Local source/config review, installed Next.js documentation review, npm dependency-tree and lockfile inspection, npm dry-run checks, and lint/test/type checks. | No blocking correctness or safety issues found. The lockfile root matches `package.json`. Next.js documents ESLint 10 support but notes bundled plugins may still emit peer warnings; npm install dry runs emit these warnings and succeed, while lint passes. `@img/sharp-wasm32` is an optional Sharp platform package brought in through Next.js's optional `sharp` dependency; `@emnapi/runtime` and `tslib` support that WASM package. They are optional/transitive artifacts, not declared RepoCompass dependencies. | No scaffold/package change recommended. If warning-free installation becomes a priority, consider ESLint 9 until the bundled plugin peer ranges include ESLint 10. `npm install --dry-run --ignore-scripts --no-audit --no-fund` and `npm ci --dry-run --ignore-scripts --no-audit --no-fund` exited successfully. `npm run lint`, `npm test` (1 test passed), `npm run typecheck`, and `git diff --check` passed. Next.js had appended its generated agent guidance to `AGENTS.md` during the earlier build; retained as intended. |
| 2026-12-03 | Final review of pending Milestone 2 changes, including the corrected architecture status/setup notes, migration, persistence, GitHub client, tests, and Evidence Pack. | Source and staged-diff inspection, secret-pattern scan of intended files, Vitest, ESLint, TypeScript, Next.js production build, and Git whitespace/status checks. | No confirmed code or schema defects; active-job constraint, transaction behavior, ID validation, and successful-snapshot preservation agree with the migration. Worker, ingestion routes, file fetching, analysis, and UI remain unimplemented. No database connection or real GitHub request was made. | `npm test` passed (5 files, 67 tests); `npm run lint`, `npm run typecheck`, `npm run build`, and staged `git diff --cached --check` passed. Staged files were limited to the approved Milestone 2 paths; secret-pattern scan found no matches. |
| 2026-12-05 | Review Milestone 3.1 selection/content handling and Milestone 3.2 database lifecycle code against the migration and mocked tests. | Source, schema, test and documentation inspection; full local validation suite. | Fixed the empty extending interface lint defect as a type alias. Confirmed transaction-scoped job locking, atomic batch/progress updates, bounded progress, conditional status updates, sanitized fixed error messages, lock-session-gated recovery on the same session, and no deletion or modification of successful snapshots or failed-job file rows. The BOM regression correction makes decoded content round-trip to the original bytes used for hashing. No further confirmed defect found in the reviewed paths. | Full post-fix test/lint/typecheck/build and diff-check results are recorded in Stage 4. No live PostgreSQL concurrency behavior was verified. |

| 2026-12-05 | Review Milestone 3.3 worker orchestration and Next.js startup integration. | Next.js instrumentation guide review, source/test inspection, mocked tests, lint/type/build validation. | Confirmed dedicated-session advisory lock acquisition before recovery; bounded four-request fetch batches and hard five-minute deadline; signal cancellation on lock loss; conditional job lifecycle handling; shutdown drain and unlock; and test/build guards in instrumentation. The existing commit SHA is used to resolve the tree, and the worker does not modify prior successful jobs. No confirmed defect remains in the reviewed code. The test suite does not prove real PostgreSQL lock behavior; operational database validation is intentionally omitted. | `src/lib/indexing/worker.ts`, `src/instrumentation.ts`, and adjacent tests. Full results are in Stage 4. |
| 2026-12-05 | Review full pending Milestone 3 implementation and prepare real PostgreSQL integration coverage without executing it. | Read-only review of worker, lifecycle, GitHub client, file selection, instrumentation, schema and tests; mocked tests and local static validation. | **High:** separate worker lifecycle connections could outlive advisory-lock ownership. Fixed by reusing the dedicated lock-owning session for all worker database operations and suppressing failure writes after lock loss. Added regression coverage. Remaining operational risk: PostgreSQL session loss/lock behavior is covered by prepared integration cases but those tests have not run. No schema or dependency changes. | Integration suite is opt-in and documented; default validation results appear in Stage 4. |
| 2026-12-06 | Final review of pending Milestone 3 changes and user-reported PostgreSQL integration results. | Complete source/config/test/documentation review, credential/generated-file exclusion review, Codex-run default tests/lint/typecheck/build/diff check, plus user-provided live-test report. | No further confirmed defects found after the lock-session write fix. The user-reported live suite and unchanged development row counts support the PostgreSQL lifecycle behavior; Codex did not independently execute those tests. The initial startup delay remains undiagnosed and is not attributed to a cause. No migration or dependency changes are included. | See Stage 4 for separate manual and Codex validation records; staged changes were reviewed before commit. |
| 2026-12-06 | Review Milestone 4.1 repository submission endpoint and ref-validation change. | Source review, request-boundary tests, GitHub client/persistence interface review, and default lint/type/test/build checks. | Confirmed strict body byte limit, content-type/schema validation, browser-origin checks, bounded global rate policy, GitHub fixed-host calls, active-job preflight, transaction/index race handling, generic safe failures, and response field allowlisting. Rate limiting intentionally does not trust forwarded IPs; because the limiter is process-wide, callers share its budget and it is not a distributed control. No schema or dependency change. | Unit tests cover boundary/error/race paths. No live PostgreSQL or GitHub access was performed. |
| 2026-12-06 | Review Milestone 4.2 read APIs and the earlier submission milestone against schema, client, worker, and tests. | Installed Next.js Route Handler guide; source, SQL, mocked test, and documentation review; default validation commands. | No confirmed functional or security defect found in the submission path. Corrected stale README statements about the submission API and pending status URL, plus an implementation-plan statement that API failure propagation remained planned. Verified all four GET routes are dynamic Node.js handlers, use parameterized narrow queries and explicit response maps, map errors to fixed public contracts, and keep snapshot reads on succeeded jobs. Keyset timestamps retain microseconds as UTC text and are re-bound as timestamptz; no JS Date conversion occurs in cursor generation. GitHub quota and the process-wide shared submission limiter are documented limitations. | No migration/dependency change. Opt-in PostgreSQL tests are prepared but were not executed. Validation results are in Stage 4. |
| 2026-12-06 | Final review Milestone 4.1/4.2 for Milestone 4.4. | Pending diff, schema, API/query source, tests, docs, and scoped credential/generated-file review. | No confirmed functional or security defect found. Pending files are limited to Milestone 4.1/4.2 API code, tests, and documentation; no migration or dependency changes. The public API has no authentication/per-user quota; the shared limiter is process-local and GitHub REST quota is external/shared. These limitations are documented for deployment. Live results are user-reported and their independent-verification limits are explicit. | No source fix required. Default tests/lint/typecheck/build/diff-check results are in Stage 4. |

### Review topics

- Untrusted repository content is never executed.
- GitHub URL validation and ingestion limits are enforced.
- Explanations link to indexed evidence.
- Indexing progress and failure states are understandable.
- The persistent runtime is appropriate for in-process tasks.
- No deferred technology or feature has entered scope without a documented reason.

## Stage 6 — Document

### Objective

Keep project instructions, architecture, implementation steps, setup guidance, and challenge evidence understandable and current.

### Evidence log

| Date | Prompt / task | Codex capabilities used | Documents updated | Review / links |
|---|---|---|---|---|
| 2026-12-02 | Prepare the approved initial project documentation before application implementation. | Workspace file creation and documentation drafting. | `AGENTS.md`, `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION_PLAN.md`, `docs/EVIDENCE_PACK.md`. | Initial documentation set; pending user review. |
| 2026-12-02 | Document how to install and run the initial app, use the health check, run checks, and start the production server on a persistent Node.js host; record the actual Build and Test work. | README and evidence-pack authoring. | `README.md`; updated Stage 3 and Stage 4 evidence in this pack. | Commands are recorded from the current scaffold; database setup remains pending because database integration is not implemented. |
| 2026-12-03 | Document the PostgreSQL connection setup and security boundary without recording local credentials. | README, architecture, project-instruction, and evidence-pack updates. | `.env.example`, `README.md`, `AGENTS.md`, `docs/ARCHITECTURE.md`, and this pack. | `.env.local` remains a local ignored file; no password or connection value was copied into documentation. |
| 2026-12-03 | Document the approved initial schema, snapshot semantics, file metadata, and explicit migration workflow. | SQL and Markdown authoring. | `docs/ARCHITECTURE.md`, `db/migrations/README.md`, and this pack. | The SQL migration was reviewed as text only; it was not applied. No database schema was changed. |
| 2026-12-04 | Document secure file selection and bounded blob retrieval, including limit semantics and known detection/quota limits. | Architecture and roadmap updates; implementation and test evidence recording. | `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION_PLAN.md`, and this pack. | Documented the four defaults, exclusions versus job-level limit failures, heuristic secret detection limitations, GitHub REST quota risk, and that worker orchestration remains planned. |
| 2026-12-05 | Document Milestone 3.2 lifecycle primitives, which at that milestone preceded worker orchestration and lock acquisition, along with the reviewed BOM fix and recovered validation outcomes. | Architecture and milestone-plan editing; evidence updated from observed command results. | `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION_PLAN.md`, and this pack. | At the time of this update, documents distinguished the implemented lifecycle operations from the then-planned worker, advisory-lock acquisition, startup hooks, and API routes. Those worker items were implemented and documented in the subsequent Milestone 3.3 entry below. Validation and the earlier command-runner interruption are recorded accurately. |

| 2026-12-05 | Document completed worker orchestration, startup/runtime constraints, test evidence, and the remaining API/UI/analysis scope. | Architecture, roadmap, README, and Evidence Pack editing based on reviewed implementation and command results. | `README.md`, `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION_PLAN.md`, and this pack. | Documentation describes instrumentation startup, the initial schema requirement, persistent-runtime constraint, fixed resource limits, and still-planned user-facing ingestion flow without claiming API or analysis features exist. |
| 2026-12-05 | Document Milestone 3.4's lock-session write invariant and safe PostgreSQL integration-test setup. | README, architecture, roadmap, migration instructions, and Evidence Pack updates. | Documented that the suite is opt-in, isolated to `repocompass_test`, requires an explicit test URL, and has not been run. Clarified the lock-owning session's role in preventing stale-worker writes. | README and `db/migrations/README.md` provide setup/command; `docs/ARCHITECTURE.md` and `docs/IMPLEMENTATION_PLAN.md` distinguish implemented preparation from pending live verification. |
| 2026-12-06 | Record manual PostgreSQL 19 integration verification and finalize Milestone 3 documentation. | Documentation review/update based on user-reported results; Codex-run default validation. | Updated the architecture, milestone status, README, migration setup record, and Evidence Pack. Clearly label the six live integration tests as user-run, retain default unit/static/build checks as Codex-run, record 0/0/0 development counts and environment cleanup, and make no claim that the earlier startup delay was diagnosed. | Exact validation output and source delivery are recorded in Stage 4 and Stage 7. |
| 2026-12-06 | Document the Milestone 4.1 submission API behavior and actual checks. | README, architecture, roadmap, and Evidence Pack authoring from implemented code and command results. | Recorded the POST-only scope, strict validation/security decisions, 202 Accepted flow, duplicate behavior, global rate limit and future status route. Updated implementation status without claiming listing/history/status GET handlers exist. | `README.md`, `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION_PLAN.md`, and this pack. |
| 2026-12-06 | Document Milestone 4.2 read API contracts, pagination precision, snapshot visibility, and actual validation. | README, architecture, implementation plan, and Evidence Pack editing based on the implemented routes, query code, tests, and command results. | Updated local API documentation and implementation status; corrected the older README sentence that said no submission API existed and the claim that status URL handling was still planned. Documented quota and shared process-local submission-rate-limit constraints. Stage 4 records the executed default checks and explicitly notes that the new PostgreSQL integration cases were not run. | `README.md`, `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION_PLAN.md`, and this Evidence Pack. |
| 2026-12-06 | Finalize Milestone 4.4 docs with user-reported live integration and local end-to-end results. | README, architecture, implementation plan, Evidence Pack updates; Codex-run checks distinguished from user-run checks. | Recorded repository, commit and job identifiers; request flow, progress, user-reported persisted file metadata, worker time, database counts, and successful route/health responses. Explicitly did not claim independent content/hash, response-header, or multi-file verification. Documented unauthenticated API, shared limiter, and GitHub quota limitations. | `README.md`, `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION_PLAN.md`, and this pack. |

### Documentation checklist

- [x] Project-specific Codex instructions.
- [x] Initial architecture and technical decisions.
- [x] One-month implementation milestones.
- [x] Living evidence structure for all eight challenge stages.
- [x] Scaffold setup and check commands in the root README.
- [x] DATABASE_URL local setup and safe connectivity check instructions.
- [x] Initial repository, indexing job, and job-scoped file schema plus migration application instructions.
- [ ] Deployment runbook after the persistent host is selected.

## Stage 7 — Ship

### Objective

Prepare and deliver the MVP on a persistent Node.js runtime with PostgreSQL.

### Evidence log

| Date | Prompt / task | Codex capabilities used | Deployment target and result | Verification / links |
|---|---|---|---|---|
| 2026-12-06 | User-run local production-mode smoke test for Milestone 4.4. | User started the persistent Node.js production server; Codex recorded the user-provided result. | Local Windows host at `127.0.0.1:3001`, configured for the dedicated `repocompass_test` database. Application and database health passed, followed by repository submission, list, detail, history, and job-status requests for one public repository. | This verifies a local production-mode process only. No hosted deployment or public release occurred. Live details and verification limits are in Stage 4. |

### Release record

Record the selected host, runtime configuration, database setup, migrations, release identifier, smoke checks, rollback approach, and known limitations. Never include credentials.

## Stage 8 — Automate

### Objective

Record useful automation for repeatable quality checks and operational maintenance without expanding the MVP unnecessarily.

### Evidence log

| Date | Prompt / task | Codex capabilities used | Automation added or changed | Result / links |
|---|---|---|---|---|
| — | Not started. | — | — | — |

### Automation candidates

Consider only after the core workflow is stable: repeatable lint/type/test checks, migration validation, and a deployment smoke check. Record the trigger, action, observed result, and maintenance owner for each adopted automation. No automation is configured yet.

## Final challenge summary (complete at the end)

- Delivered MVP capabilities:
- Deferred scope and rationale:
- Test and review evidence:
- Deployment result:
- Automation result:
- Key lessons and next steps:
