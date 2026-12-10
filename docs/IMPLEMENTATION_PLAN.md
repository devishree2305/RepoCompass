# RepoCompass Implementation Plan

## Goal and constraint

Deliver the Repository Understanding MVP within a one-month challenge. Favor a small, coherent implementation over additional services or deferred features. Update this plan as milestones complete or priorities change.

## Milestones

Status labels distinguish implemented foundations from the complete product capabilities still planned. “In progress” means only the listed parts are implemented; it does not imply an end-to-end ingestion workflow.

### 1. Foundation and project decisions — **Completed**

- Set up the Next.js, React, and TypeScript application, shared conventions, homepage, health endpoints, linting, tests, typecheck, and production build scripts.
- Configure PostgreSQL access through `DATABASE_URL` using a reusable `pg` pool and a read-only database health check.
- Add the version-controlled initial schema migration for repositories, indexing jobs, and job-scoped repository file snapshots. The user reported applying and verifying this migration locally; it is not applied by app startup.
- Document migration use with `psql` in `db/migrations/README.md`.
- Record persistent Node.js deployment assumptions and local setup instructions.

### 2. Public repository ingestion — **In progress**

- **Completed:** strictly parse public GitHub repository URLs and a separately supplied optional ref; retrieve public repository metadata, resolve a commit, and fetch its recursive tree through the fixed GitHub REST API host.
- **Completed:** transactionally upsert repository metadata and create a queued indexing job with the requested ref and resolved commit SHA. The database partial unique index prevents multiple active jobs per repository.
- **Completed:** select safe repository blobs, validate POSIX paths, classify file types and common languages, exclude symlinks/submodules/generated/dependency/binary/oversized/secret-oriented files, strictly validate UTF-8, screen common secret patterns, and hash accepted raw bytes with SHA-256.
- **Completed:** retrieve individual GitHub blobs by SHA with fixed-host requests, response-size caps, strict base64/metadata validation, redirect rejection, timeouts, and sanitized errors.
- **Completed:** add database lifecycle primitives for atomic `FOR UPDATE SKIP LOCKED` job claims, valid state transitions, transactional file-batch persistence/progress, sanitized terminal failures, and lock-session-guarded interrupted-job recovery. Existing successful snapshots remain untouched, and failed-job file rows are retained.
- **Completed:** orchestrate bounded tree/blob processing with database lifecycle operations. The single-process worker acquires a dedicated-session PostgreSQL advisory lock before recovery and processing, enforces a five-minute job deadline and concurrency-four blob batches, stops on lock loss, and supports graceful SIGINT/SIGTERM shutdown.
- **Completed:** start the worker through the Next.js Node.js instrumentation hook, with test/production-build guards and process-wide duplicate-initialization protection.
- **Completed (Milestone 4.1):** add `POST /api/repositories` for public repository submission with bounded strict JSON validation, same-origin browser checks, Git ref validation, active-job preflight and race-safe persistence conflict handling, sanitized error mapping, and a single-process submission token bucket.
- **Completed (user-reported local end-to-end verification):** production server started against the dedicated test database at `127.0.0.1:3001`; both health endpoints passed; all five submission/list/detail/history/job-status operations succeeded for `octocat/Hello-World` at `master`, resolved commit `7fd1a60b01f91b314f59955a4e4d4e80d8edf11d`. Repository ID `a9934559-ce62-4a70-920b-6b2b2a5d3072`, job ID `701a9e19-9dc4-4588-a990-d48838755e08`; job moved queued to succeeded, processed 1/1 files at 100% in approximately 1.073 seconds. The user reported one README row classified as documentation, 13 bytes, and latest snapshot/history visibility. No independent file-content/hash, HTTP-header, or multi-file verification is claimed.
- **Completed (Milestone 4.2):** add `GET /api/repositories`, `GET /api/repositories/{repositoryId}`, `GET /api/repositories/{repositoryId}/indexing-jobs`, and `GET /api/indexing-jobs/{jobId}`. The APIs use strict UUID/query validation, bounded keyset pagination with microsecond-preserving cursors, allowlisted response fields, sanitized failure messages, no-store caching, and successful-snapshot selection independent of newer attempts. The `POST /api/repositories` status URL now resolves to the job detail route.
- **Completed (Milestone 5.1):** add `GET /api/repositories/{repositoryId}/files/tree`. It derives deduplicated direct children from stored relative file paths, pins each request to one successful snapshot, supports snapshot/directory-bound keyset cursors, and returns file metadata without selecting source content or hashes. Failed, active, and foreign snapshot files are excluded. No schema or dependency change.
- **Completed (Milestone 5.2):** add `GET /api/repositories/{repositoryId}/files/{fileId}?snapshotId={jobId}`. A single parameterized query returns stored content only when the file belongs to the requested repository and specified successful snapshot. Older successful snapshots remain readable; active, failed, foreign, mismatched, null-content, and over-256-KiB content is not exposed. UTF-8 byte length is enforced, empty files remain valid, and response fields exclude hashes and internal diagnostics. The static `files/tree` route remains alongside the dynamic file route. No schema or dependency change.
- **Completed in the selection utility:** default bounds of 10,000 tree entries, 1,000 selected blobs, 256 KiB per file, and 20 MiB aggregate selected size. Per-file oversize is an intentional exclusion; tree, selected-blob, aggregate-size, and malformed-tree results are job-level failures.
- **Completed in worker and status API:** enforce an overall five-minute processing deadline and map selection, GitHub, lock-loss, and persistence errors to sanitized lifecycle codes. The job detail and history endpoints expose only approved public failure codes and fixed messages.

### 3. JavaScript and TypeScript analysis — **In progress (M6.1 feasibility, M6.2 extraction, M6.3 persistence, M6.4 worker integration)**

- **Completed (M6.1 spike):** define a replaceable parser interface and a TypeScript Compiler API adapter using `createSourceFile` for JS, JSX, TS, and TSX, with explicit extension mapping, bounded syntactic summaries, parser diagnostics, UTF-16 source ranges, and malformed-source recovery.
- **Completed (M6.1 spike):** prototype a bounded Node worker-thread client with a fixed safe error contract, timeout termination, cleanup, replacement, bounded queue/results, no inherited environment, and Next.js trace configuration for the worker assets. This prototype is not integrated with indexing or startup.
- **Completed (M6.2 in-memory foundation):** extract bounded syntactic declarations, export evidence, and import/export/dynamic-import/require references; resolve relative references against a supplied successful-snapshot path manifest; and build deterministic file-level dependency graph summaries with edge evidence, external/unresolved/ambiguous/unsupported classifications, cycles, explicit skipped-file counts, reasons, and incomplete-coverage flags.
- **Completed (M6.3 persistence foundation):** add migration 0002 with versioned `analysis_runs`, per-file results, symbols, and module references; enforce run/snapshot/file/target scope with composite foreign keys; create idempotent run identities only for successful indexing snapshots; persist bounded batches transactionally; and publish only terminal `succeeded` or `partial` runs with explicit coverage semantics. Publication reconciles processed-reference coverage with persisted reference counters.
- **Verified (M6.3):** the user reports migration 0002 applied to the dedicated PostgreSQL 19 `repocompass_test` database and all 17 opt-in integration tests passed on 2026-12-10. A later run with the processed-reference publication guard passed analysis persistence 4/4 but failed one indexing pagination test (16/17 overall). The user reports integration test cases passed after integration-file serialization, without exact totals. The user also reports applying migration 0002 to development database `repocompass` on 2026-12-10 and verifying all seven tables.
- **Integration isolation follow-up:** source inspection found shared test-database fixture interference between parallel integration files. The integration config now uses `fileParallelism: false`; the user reports the test cases passed afterward. Exact counts, duration, and number of runs were not provided. The original fixture correction and all reported run results are documented in the Evidence Pack.
- **Completed (M6.4 worker integration):** reuse the persistent indexing worker and its PostgreSQL advisory lock; reconcile successful snapshots into versioned analysis runs; atomically claim runs with `SKIP LOCKED`; alternate indexing and analysis work; parse only bounded stored content from the successful snapshot; persist explicit file outcomes and coverage in bounded transactions; recover interrupted/transient failures with a three-attempt cap; preserve prior published analysis; and cancel analysis on lock loss/shutdown. No schema or dependency change.
- **Not implemented:** analysis API/UI, search, or AI explanations. Parser references remain syntactic; there is no TypeScript type-checker, semantic scope analysis, `tsconfig`/package metadata loading, or runtime dependency certainty. Alias resolution is not attempted.
- **Planned:** infer likely entry points from explicit repository evidence such as package metadata, supported configuration, and import reachability; filename conventions alone are not proof. Ingestion currently stores `is_entry_point = false`.
- **Completed (M6.3):** persist file-level parser results and dependency references with snapshot and source-location evidence. Dependency edges continue to be derived rather than stored redundantly.
- Keep extension points clear for future analyzers without implementing other languages now.
- **M6.4 validation status:** Codex-run unit tests and the user-run opt-in PostgreSQL suite cover worker orchestration and persistence. The user first reported 19/20 integration tests; source review corrected PostgreSQL `BIGINT` string handling in the analysis manifest and aligned the integration retry dependency with production behavior. The user then reported 20/20 integration tests and a successful production-server analysis smoke against `expressjs/morgan`. Codex reran 428 default tests across 37 files, lint, typecheck, production build, and diff check successfully; it did not connect to PostgreSQL or perform the smoke test. Two root-directory CommonJS references remain unsupported because package `main`/`exports` metadata is outside the current resolver; coverage records the gap rather than guessing.
- Future analysis results must report analyzed and skipped indexed-source counts, explicit skip reasons, and incomplete coverage rather than silently omitting files. Future dependency exploration must provide an accessible dependency list alongside a bounded interactive visual graph.

M6.1 measured TypeScript 5.9.3 on Windows x64 / Node 22.17.0. Limits and timings are documented in `docs/ARCHITECTURE.md` and the Evidence Pack; parser timeout, memory, AST, graph, and whole-run limits remain provisional pending broader measurement. Linux compatibility and clean production-only installation are outstanding.

### 4. Repository exploration and dependency mapping — **Planned**

- **Completed (Milestone 5.5):** present the repository file tree from one successful snapshot, lazy-load directory contents with independent cursor pagination, and show file metadata and stored content in a read-only source viewer. Every tree/content request stays pinned to the selected successful snapshot; switching snapshots cancels requests and clears explorer state.
- Show language composition and likely entry points.
- **Completed (Milestone 5.5):** let users inspect and copy source text safely with line numbers, path breadcrumbs, language/type/size/entry-point metadata, empty/loading/error states, and plain-text fallback. Import/dependency navigation remains planned with code analysis.
- Provide useful empty, loading, and indexing states.
- **Completed (Milestone 5.3 foundation):** replace the scaffold landing page with a dark, responsive application shell; add Overview/Repositories navigation, public project link, public-repository intake, real cursor-paginated repository listing, and a repository summary page using the existing APIs. The submission gate is released on validation errors so users can correct input and retry. Snapshot exploration followed in Milestone 5.5.
- **Completed (Milestone 5.4):** extend repository pages into dashboards with repository identity and GitHub link, current/latest attempt details, live status/progress polling, timestamps, safe failures, and cursor-paginated indexing history. Polling is sequential, uses bounded transient backoff and a ten-minute monitoring window, and refreshes repository/history data on terminal status. The latest successful snapshot remains independently visible. Next.js loopback URL normalization is handled using the direct Host authority only in that case; forwarded headers are not trusted. The user reports successful browser submission/indexing for `octocat/Spoon-Knife` (3/3 files, succeeded, latest snapshot available) on December 7, 2026. No schema, API-contract, dependency, or infrastructure change.
- **Completed (Milestone 5.6 implementation):** refine the existing shell without a redesign: reduce homepage hero height, avoid a repeated Repositories heading, improve secondary-text contrast, tighten status-card spacing, add accessible commit-SHA copy controls, add compass-inspired SVG branding/app icon, and distinguish file/folder glyphs. Existing responsive layouts, focus styles, explorer scroll chaining, horizontal source scrolling, and snapshot behavior are preserved. The user reports passing all 13 PostgreSQL integration tests, including backend nested-directory pagination and snapshot isolation. The user also reports checking the desktop homepage/explorer and the mobile homepage at 400 px. Comprehensive mobile-explorer/tablet, keyboard, browser-console, nested-tree browser pagination, and browser snapshot-switch verification remain outstanding; see the Evidence Pack for exact attribution and automated results.
- **Completed (Milestone 5.5):** add a split-pane keyboard-accessible explorer, responsive stacked layout, explicit successful-snapshot selector, path-bound independent pagination, duplicate/cursor-cycle guards, stale-response cancellation, and a source viewer using approved `prism-react-renderer`. Highlighting is bounded to 64 KiB and 5,000 lines; unsupported, oversized, and failed-render cases use escaped text. No API or schema change.

### 5. Search and evidence-grounded explanations — **Planned**

- Search file paths and extracted symbols using PostgreSQL.
- Define a provider-neutral explanation interface and a replaceable adapter boundary.
- Supply relevant indexed evidence to the explanation use case and expose evidence references in results.
- Avoid choosing or binding to a specific AI provider as part of the initial architecture.

### 6. Test, review, and release readiness — **In progress**

- **Completed to date:** focused mocked tests for GitHub URL/client behavior, secure file selection, transactional repository/job persistence, database lifecycle primitives, worker lock/recovery/orchestration/deadline/shutdown behavior, instrumentation gating, and read API routes/queries, plus scaffold and database connectivity checks. The default Codex-run suite passed 246 tests across 19 files; it does not itself execute the live HTTP-to-worker flow.
- **Completed:** add an opt-in PostgreSQL integration suite for actual advisory-lock exclusion, concurrent `SKIP LOCKED` claims, transaction rollback, recovery, status/progress transitions, and successful-snapshot preservation. It requires an explicit `REPOCOMPASS_TEST_DATABASE_URL` to a dedicated `repocompass_test` database and refuses the process `DATABASE_URL` target when equal. Exact isolated setup is documented in `db/migrations/README.md`. The user reports manually applying the existing migration and passing all eight PostgreSQL 19 integration tests in 1.56 seconds. Both databases began at 0/0/0; final counts were 1/1/1 in repocompass_test and 0/0/0 in development. Codex did not execute the live integration suite.
- **Completed (user-reported Milestones 5.1/5.2 checks):** all 11 Milestone 5.1 PostgreSQL tests passed in 1.34 seconds after the pagination test was made independent of pre-existing repository rows. For Milestone 5.2 the user reports all PostgreSQL integration tests passed, but no exact test count or duration was supplied. User-run HTTP smoke tests succeeded for both file APIs against retained `octocat/Hello-World`; content returned exact `Hello World!\n` and README metadata, without hashes. Codex did not run these live checks.
- **Planned:** test ingestion limits and state transitions, analyzers, dependency extraction, search, and evidence references.
- Exercise representative JavaScript and TypeScript repositories and document coverage gaps.
- Review security boundaries, failure states, query performance, and persistent-runtime assumptions.
- Prepare deployment instructions for a persistent Node.js host and PostgreSQL.
- Record implementation, tests, review, deployment, and automation evidence as the work occurs.

## One-month sequencing

Use four weekly checkpoints: foundation and ingestion; analysis and persistence; exploration, search, and explanations; then hardening and deployment. Reassess scope at each checkpoint. Preserve the MVP priorities and defer work that would require new infrastructure or expand beyond repository understanding.

## Continuous integration foundation — implemented

The early automation foundation is `.github/workflows/ci.yml`: pushes and pull requests for `main`, plus manual dispatch, run lint, typecheck, default tests, and production build on the `.nvmrc` Node version. An isolated PostgreSQL 17 service job creates the dedicated test role/database, applies numbered migrations in order, and runs the opt-in serialized integration suite. The workflow is SHA-pinned, read-only, bounded, and does not deploy. Remote execution still needs confirmation after this workflow is pushed and run in GitHub Actions; deployment, release automation, scheduled tasks, reusable skills, and Codex PR review remain planned.

## Acceptance checklist

- A developer can submit a public GitHub repository and see indexing progress and errors.
- The repository file/directory structure is explorable.
- JavaScript and TypeScript files are recognized, with likely entry points surfaced.
- Imports and dependency relationships are navigable and tied to source locations.
- Search returns useful paths and symbols.
- File/module explanations cite indexed repository evidence and call an abstract provider interface.
- The app can run locally with PostgreSQL and deploy on a persistent Node.js runtime.
- The challenge evidence pack is maintained under the eight required stages.

## Local development

The application scaffold, PostgreSQL connectivity, and initial migration are present. From the repository root, use Node.js 22.12 or newer and npm:

1. Install dependencies with `npm install`.
2. For database-backed local use, copy `.env.example` to the ignored `.env.local` and set `DATABASE_URL` to the local PostgreSQL connection. Keep credentials out of committed files.
3. Start PostgreSQL and create the development database/user if they do not already exist.
4. Apply the initial schema once, using the protected `psql` connection approach and command documented in `db/migrations/README.md`. The migration is not run automatically by the application.
5. Start the development server with `npm run dev`. The homepage is at `http://localhost:3000`; liveness and database connectivity checks are `/api/health` and `/api/health/database`.

Available package scripts in `package.json` are `npm run dev`, `npm run build`, `npm start`, `npm run lint`, `npm test`, `npm run test:watch`, `npm run test:integration`, and `npm run typecheck`. The default `npm test` suite is database-free. Run the opt-in PostgreSQL suite only against a separately provisioned and migrated `repocompass_test` database as described in `db/migrations/README.md`.

The GitHub URL parser/API client, transactional repository/job persistence, in-process indexing and analysis worker, ingestion/status APIs, snapshot-pinned file APIs, repository shell/dashboard, and snapshot-pinned file explorer/source viewer are implemented. M6.1–M6.4 provide bounded JavaScript/TypeScript parsing, snapshot-manifest resolution, dependency graph summaries, versioned persistence, and internal worker integration. Analysis read APIs and UI, search, and AI explanations remain planned. Local development does not require Redis, BullMQ, pgvector, or an AI-provider key. Run the worker on a persistent Node.js runtime, not a serverless runtime that may terminate background work.
