# RepoCompass Architecture

## Purpose

This document records the initial architecture for RepoCompass's one-month Repository Understanding MVP. It is a living decision record and should be updated when the architecture changes.

## Implementation status

The implemented application includes the Next.js scaffold and health endpoints, PostgreSQL connectivity and schema, GitHub validation/client, secure bounded indexing worker, repository submission/status APIs, snapshot-pinned tree/content APIs, and (Milestones 5.3–5.6) a responsive application shell, repository intake/listing, repository dashboard, live job progress/history, and a snapshot-pinned interactive file explorer with a read-only source viewer. Milestone 5.6 adds targeted visual/accessibility refinements: a compass-inspired SVG brand and app icon, a shorter homepage hero, a single Repositories page heading, higher secondary-text contrast, denser status cards, copy buttons for commit SHAs, and distinct file/folder icons. The user reports successful local production-server runs through repository submission, worker completion, tree reads, and file-content retrieval for one public repository. For Milestone 5.6, the user reports desktop homepage/branding/form/explorer/highlighting/metadata/copy/scroll checks and a mobile homepage check at 400 px; this does not establish comprehensive mobile-explorer/tablet, keyboard, console, nested-tree browser pagination, or browser snapshot-switch behavior. The user also reports all 13 PostgreSQL integration tests passed, covering backend nested-directory pagination and snapshot isolation; Codex did not connect to PostgreSQL. Milestone 6.1 adds a feasibility-only TypeScript Compiler API parser adapter and isolated worker-thread prototype; it is not connected to indexing, persistence, or API routes. Full symbol/dependency analysis, entry-point detection, search, and AI explanations remain planned; the architecture and data-flow sections below distinguish intended future behavior from implemented behavior.

## MVP behavior

The application accepts a public GitHub repository, indexes a bounded set of files, and lets a developer explore its structure, language mix, likely entry points, JavaScript/TypeScript imports and dependencies, and searchable files or symbols. It can provide file and module explanations grounded in indexed source evidence.

## Technology choices

- **Web application:** Next.js, React, and TypeScript.
- **Runtime:** Node.js on a persistent runtime. The initial in-process indexing runner requires the application process to remain alive; serverless runtimes that may stop background work are not suitable for this design.
- **Persistence:** PostgreSQL for repository metadata, indexing jobs and progress, file and symbol records, imports/dependencies, and evidence references.
- **Repository source:** Public GitHub metadata and file content, subject to bounded ingestion limits.
- **Analysis:** The M6.1 spike establishes a small replaceable parser contract and a TypeScript Compiler API adapter for JS/JSX/TS/TSX syntax. A shared analysis lifecycle and production analyzers remain future work. Existing indexing recognizes language labels but does not detect entry points; it currently stores `is_entry_point = false`.
- **Explanations:** A replaceable AI provider interface. Application use cases depend on the interface and pass repository evidence as context; provider-specific SDKs and configuration remain behind an adapter. No AI vendor is selected by this initial architecture.

## Initial topology

```mermaid
flowchart LR
    Dev[Developer] --> App[Next.js application on persistent Node.js]
    App --> PG[(PostgreSQL)]
    App --> GH[Public GitHub]
    App --> Runner[In-process indexing runner]
    Runner --> GH
    Runner --> Analyzer[Language-neutral analysis pipeline]
    Analyzer --> JS[JavaScript analyzer]
    Analyzer --> TS[TypeScript analyzer]
    Analyzer --> PG
    App --> Provider[Replaceable explanation provider interface]
    Provider --> Adapter[Provider adapter, selected later]
```

The application owns the initial HTTP interface and indexing runner. Indexing jobs and progress are persisted in PostgreSQL so the UI can report state and the process can recover or retry work according to the implemented job lifecycle. The deployment must use a persistent Node.js process; in-process work is not appropriate for an environment that may terminate the application after a request.

## Boundaries and data flow

1. A user submits a public GitHub URL.
2. The server validates the URL and retrieves repository metadata.
3. The application creates a PostgreSQL indexing record and schedules bounded work with its in-process runner.
4. The runner fetches allowed repository files, excluding configured generated, vendored, binary, and oversized content.
5. Shared analysis stages pass files to the matching language analyzer and persist extracted structure and relationships.
6. The UI reads stored results, search matches, and indexing progress through application routes.
7. An explanation use case gathers relevant indexed source evidence and invokes the provider interface. The result retains links or references to evidence. Provider selection is a later decision.

## Application shell and repository intake

The browser UI is a thin client of the existing same-origin APIs. `src/app/layout.tsx` owns shared metadata and the persistent `AppHeader`; the `/` overview combines public-repository intake with a compact real repository list, `/repositories` provides the full cursor-paginated list, and `/repositories/{repositoryId}` fetches the existing repository summary. Reusable client components live in `src/components/`; API request types, browser-safe URL/ref validation, fixed public error copy, and list de-duplication live in `src/lib/client/repositories.ts`. Server database, GitHub, and persistence modules are not imported into client components.

The intake form submits the existing `POST /api/repositories` contract and navigates to the repository page on `202`. A component-local gate prevents overlapping submissions and is released when client-side validation rejects input or the request fails. The list passes opaque cursors through unchanged, de-duplicates by repository UUID, cancels stale requests, and ignores results from superseded refreshes. The UI maps server error codes to fixed user-facing text and treats API repository fields as ordinary React text; it never renders repository text as HTML. No new package or backend contract is required.

The submission route checks a supplied Origin and rejects `Sec-Fetch-Site: cross-site`. Next.js canonicalizes loopback hosts in `NextRequest.url` to `localhost`; for this specific rewrite, the check compares Origin against the direct incoming `Host` authority, preserving scheme and port. It does not use forwarded headers. Other host comparisons remain exact. Regression tests cover valid same-origin requests and mismatching Origin rejection.

### Repository dashboard progress and history

The dashboard reads the repository summary, current attempt status from `GET /api/indexing-jobs/{jobId}`, and cursor-paginated attempts from `GET /api/repositories/{repositoryId}/indexing-jobs`. Polling is a single sequential request loop at a 1.5-second interval. Transient failures use exponential backoff capped at eight seconds; monitoring ends for terminal jobs, component/job changes, or after ten minutes. Requests are aborted when obsolete. A polling failure or monitoring timeout is presented as a monitoring problem and never changes the server's job status. Terminal status refreshes both the repository summary and history. The user reported a successful browser submission/indexing flow for `octocat/Spoon-Knife` on December 7, 2026 (3/3 files, succeeded, snapshot available); queued/running states were not reported as visually observed.

Progress uses the API's actual nullable total and percentage. Unknown totals render an indeterminate native progress element; known totals show the persisted percentage and file counts, including succeeded zero-file jobs. The latest successful snapshot is always read from the repository summary and rendered separately from the current/latest attempt, so queued, running, or failed work cannot replace it in the dashboard. The dashboard's Explore Codebase action passes the successful snapshot ID to the explorer route.

### Snapshot-pinned file explorer

`/repositories/{repositoryId}/explore?snapshotId={jobId}` is a client-side workspace backed only by the existing tree and file-content APIs. When opened from the dashboard it starts with that successful snapshot; otherwise it resolves the latest successful snapshot once. The resolved ID pins root and nested tree pages, independent per-directory cursors, and all file-content requests. The snapshot selector permits explicit selection of another successful history entry; a selection resets the tree, content, and outstanding requests. Pagination merges duplicate child paths safely and detects cursor cycles. Invalid response shape, unsafe paths, mismatched snapshot metadata, and oversized cursors are rejected by the browser client as defense in depth.

The tree uses semantic nested lists and buttons with keyboard activation and left/right expand/collapse behavior. The source viewer displays file metadata, breadcrumbs, copy feedback, line numbers, and content as React text only. Repository content is untrusted and is never inserted as HTML or executed. The approved `prism-react-renderer` (MIT) renders token spans for supported JavaScript/TypeScript and common text/config languages; a 64 KiB / 5,000-line highlighting bound, unsupported-language path, and rendering error boundary fall back to plain escaped text. Very long sources omit per-line numbering to bound rendering work. Empty files remain distinct from unavailable content. The layout stacks on narrow viewports. No API or schema change was needed.

## Initial data concepts

The initial schema covers repositories, indexing jobs/status, and job-scoped file snapshots. Later schema milestones can add detected symbols, imports/dependency edges, and evidence references for explanations alongside the implementation that needs them. Search should use PostgreSQL capabilities initially; a separate search engine or vector store is not part of the MVP.

### Initial repository snapshot schema

The first version-controlled schema is in `db/migrations/0001_create_repository_index_tables.sql`. It creates:

- `repositories`, uniquely identified by the GitHub repository ID and a normalized full name.
- `indexing_jobs`, with `queued`, `running`, `succeeded`, and `failed` states. A partial unique index allows at most one queued/running job per repository.
- `repository_files`, with a unique path per job snapshot, normalized extension metadata, a constrained file type (`source`, `config`, `documentation`, or `other`), detected language, and optional bounded text content plus SHA-256.

Application-generated UUIDs are used; no database UUID extension is required. Files reference indexing jobs, and jobs reference repositories. Both foreign keys cascade on delete, so deleting a repository removes its jobs and their files. Failed-job file rows are retained for diagnosis. Application reads must select files through successful jobs only. The active snapshot is the successful job with the greatest `finished_at` (using a stable ID tie-breaker), so a later failed attempt does not displace it. Extensions are lowercase with a leading dot; extensionless files use `NULL`.

Only eligible, bounded text is stored in PostgreSQL; binary, generated, vendored, oversized, and excluded content is not stored as source text. The worker enforces aggregate/per-file limits and validates normalized relative paths before persistence. The migration is applied explicitly with `psql`, stop-on-error, and single-transaction mode as described in `db/migrations/README.md`; it is not run by application startup. The schema and worker now persist file snapshots, while code analysis remains unimplemented.

## PostgreSQL connection boundary

The application uses the `pg` driver through one lazily initialized, reusable `Pool` in `src/lib/db/pool.ts`. It reads its connection string exclusively from `DATABASE_URL`, uses a small bounded pool and a connection timeout, and runs only in the Next.js Node.js runtime. The database health route performs a read-only `SELECT 1`; it returns generic availability status and never exposes connection details or raw errors. The existing app health endpoint remains independent of database availability.

Local credentials belong in the ignored root `.env.local`; `.env.example` contains only a fake password placeholder and the expected local database/user/host/port. No tables or schemas are created in the connectivity milestone. Future schema changes belong in numbered SQL migrations under `db/migrations/`, applied explicitly with `psql` and stop-on-error enabled. No ORM or migration framework is part of this plan.

## GitHub API client boundary

`src/lib/github/repository-url.ts` parses only HTTPS repository-root URLs on `github.com`; repository refs are a separate bounded input. `src/lib/github/client.ts` uses Node's built-in `fetch` to call only fixed `api.github.com` endpoints for public repository metadata, commit resolution, recursive trees, and individual Git blobs by SHA. It rejects redirects, applies request timeouts and caller cancellation, bounds response bodies, validates response shapes and canonical base64, reports sanitized typed errors, and carries retry timing from GitHub rate-limit headers. A truncated tree is rejected so callers cannot mistake an incomplete tree for a complete repository snapshot. Fetch is injectable for deterministic tests. The worker resolves the already-stored commit SHA before reading its tree, so moving branch refs do not change the indexed revision.

## Repository submission API

`POST /api/repositories` accepts only a small JSON object containing `repositoryUrl` and an optional separate `ref`. The route validates media type, reads the body as a stream with a 4 KiB byte ceiling, rejects unknown fields, and checks a supplied `Origin` plus `Sec-Fetch-Site` for cross-origin browser submissions. Ref parsing also rejects malformed Git ref syntax while preserving branch/tag names and 40/64-character commit SHAs. Requests without a browser `Origin` remain usable by non-browser clients.

The route retrieves public repository metadata from the fixed-host GitHub client, checks for an active job by stable GitHub repository ID before resolving the commit, then reuses the transactional repository/job persistence operation. The active-job partial unique index is the race-safe final guard; a unique-index conflict triggers a follow-up active-job lookup and returns `409`. A successful submission returns `202` immediately with the queued job, resolved commit SHA, initial progress, `Location`, and a working `/api/indexing-jobs/{jobId}` status URL. No API request waits for the background worker.

Submission protection uses a process-wide token bucket (burst 10, refilling at 10 requests/minute) suitable for the single-process MVP; it does not trust forwarded client-IP headers. Callers share this global budget, so it can be exhausted by any submitter. It is process-local and is not a distributed rate limit if deployment later uses multiple application instances. GitHub rate limits map to a generic `503` with a bounded `Retry-After`; request timeouts map to `504`, and upstream failures to `502`. Input, GitHub, database, and conflict messages are allowlisted; raw upstream/database errors and credentials are never returned. Repository source content is not included in submission responses.

## Repository and indexing-job read APIs

The read surface consists of `GET /api/repositories`, `GET /api/repositories/{repositoryId}`, `GET /api/repositories/{repositoryId}/indexing-jobs`, and `GET /api/indexing-jobs/{jobId}`. Routes validate UUIDs and a strict query allowlist; list/history pagination accepts a default page size of 20, a maximum of 50, and an opaque versioned keyset cursor. SQL formats `timestamptz` values in UTC with six fractional digits and passes that exact string back as a parameter, avoiding JavaScript `Date` millisecond truncation at cursor boundaries. Ordering is `(created_at DESC, id DESC)` with matching tuple comparisons.

These repository/job summary and status queries select explicit columns and public response mappers use explicit field allowlists. Repository summaries independently select the one queued/running job and the latest `succeeded` job ordered by `finished_at DESC, id DESC`; therefore failed or in-progress newer attempts never hide the prior successful snapshot. Snapshot file counts are scoped to that successful job. Job progress is `null` until a total is known; a succeeded zero-file job is 100% complete. Failure data comes only from the lifecycle's approved code/message map. All responses in this summary/status API group, including errors, set `Cache-Control: no-store`; they exclude source content, raw errors, credentials, and GitHub numeric IDs. File content is available only through the separately documented snapshot-pinned file-content API.

## Snapshot-pinned file tree API

`GET /api/repositories/{repositoryId}/files/tree` derives direct directory and file children from `repository_files` paths. It selects explicit metadata columns only; source text and hashes are not read. By default, one SQL statement resolves the repository's latest successful job and returns its metadata plus the requested child page, keeping snapshot choice consistent within the request. An optional `snapshotId` pins later directory requests to that same successful job and is accepted only when it belongs to the repository. If no successful snapshot exists, the response distinguishes that state with `snapshot: null`; a successful empty snapshot returns its snapshot metadata and an empty child list. Missing directories, foreign snapshots, and non-successful snapshots return a generic `404`.

Child paths are validated with the same relative POSIX path policy used by ingestion. Directory rows are grouped before paging so repeated descendant prefixes yield one folder node. Paging orders directories first, then files, with names ordered under PostgreSQL's `C` collation; the versioned cursor is bounded and bound to repository ID, snapshot ID, directory path, and the final child type/name. Continuing pages requires the explicit snapshot ID returned on page one. File nodes include IDs and safe metadata only; this endpoint does not expose stored content or hashes. Responses and errors are `no-store` and use the existing sanitized API error contract. No schema change is needed.

## Snapshot-pinned file-content API

`GET /api/repositories/{repositoryId}/files/{fileId}?snapshotId={jobId}` reads stored content from the exact successful indexing job requested. One parameterized query joins the requested repository, successful job, and file ID, so foreign, failed, queued, running, and mismatched-snapshot files are not returned. Older successful snapshots remain addressable during reindexing. The query selects only response metadata and content; hashes and internal database diagnostics are omitted.

The query filters with PostgreSQL `octet_length(content)` at the existing 256 KiB limit, and the result mapper independently checks the UTF-8 byte length and stored size. `NULL` content is unavailable and maps to the same generic `404` as a missing/inaccessible file; an empty string is returned as valid content with size zero. Content is serialized as ordinary JSON text and is never rendered, interpreted, or executed by this API. It reads PostgreSQL only; it does not consult the filesystem or GitHub. Responses and errors are `Cache-Control: no-store`. The static `files/tree` route and dynamic `files/{fileId}` route coexist as sibling path shapes; the production build verifies route registration. No schema or dependency change is needed.

The submission limiter remains process-local and shared across callers. The GitHub REST API's unauthenticated quota is also shared by application traffic and may be exhausted by per-file blob requests; production should monitor the safe rate-limit responses and use the documented persistent Node.js deployment model. No distributed limiter or GitHub credential mechanism is introduced in this milestone. The current API has no user authentication, account-level authorization, or per-user quota; repository metadata and job status are readable to callers who know or discover a UUID. This is appropriate only for the public-repository hackathon MVP. Before public multi-user deployment, add an explicit identity/authorization policy and edge-level request controls; do not rely on the process-local token bucket as a deployment-wide control.

## M6.1 static parser feasibility spike

`src/lib/analysis/types.ts` defines a language-neutral `RepositoryParser` boundary. `typescript-parser.ts` is an async adapter backed by `ParserWorkerClient`; it does not run parsing on the caller's event loop. The CommonJS parser core calls the pinned TypeScript 5.9.3 Compiler API through `createSourceFile`; it maps `.js/.mjs/.cjs`, `.jsx`, `.ts/.mts/.cts`, and `.tsx` explicitly to JavaScript/JSX/TypeScript/TSX script kinds. The CommonJS core is shared with `typescript-parser-worker.cjs`, which runs it in Node `worker_threads`. The core recognizes basic named declarations and syntactic static imports, re-exports, and literal dynamic imports. These references are syntax only: they are not resolved, and the prototype does not claim runtime dependency certainty. It does not recognize `require()` yet. The direct synchronous core call is used only by synthetic tests and the bounded benchmark.

Ranges use zero-based UTF-16 code-unit offsets, one-based line and column coordinates counted in UTF-16 code units, and exclusive end offsets. TypeScript parser diagnostics are reduced to bounded codes and positions without source snippets or localized messages. The adapter preserves and parses Unicode text, CRLF/LF, and BOM input and recovers from malformed source. It creates a `SourceFile` only: it does not create a `Program`, type-check, load `tsconfig`, resolve compiler paths/imports, execute repository code, or read repository files from disk. JavaScript and TypeScript file language labels already exist in indexing; entry-point detection does not and remains future work.

The worker request is bounded to the existing 256 KiB per-file source limit and a 512-character virtual filename. Prototype defaults are one worker, eight total active/queued requests, a 2.5-second per-request deadline, Node worker resource limits of 96 MiB old generation / 16 MiB young generation / 4 MiB stack, at most 200,000 visited AST nodes / depth 256, 200 declarations, 200 module references, and 50 diagnostics. Separate truncation flags identify AST traversal, declaration, module-reference, and parser-diagnostic caps. Worker results are structured JSON and checked against an exact field allowlist, nested value/type/position bounds, source-length range bounds, and a 256 KiB serialized byte cap before resolving a caller's request. The parent terminates an over-deadline worker, rejects active and queued work with fixed codes, and creates a replacement for subsequent work. Disposal cancels active and queued requests, clears timers, and terminates the worker; stale worker messages are ignored by request ID, and requests are serialized to avoid overlapping work in one worker. Credentials are not passed as `workerData`; the worker is created with an empty environment. Worker threads provide resource isolation and responsiveness, not a security sandbox. These resource settings are prototype values and require further load measurement before production adoption.

The deployment prototype keeps the parser worker and core as CommonJS source assets, marks `typescript` as a server external, and adds Next.js output-file-tracing includes for those assets and the TypeScript runtime package. The worker resolves from the application working directory's `src/lib/analysis` path. Windows Node 22 and the Next production build/trace are the evaluated environment; Linux and a production-only deployment installation are not confirmed. An offline save-prod install attempt and two temporary production-only `npm ci --omit=dev` attempts could not complete because npm lacked cached registry metadata. Package metadata and lockfile were adjusted manually to promote the already-installed package without changing its version; a clean production-only installation remains outstanding.

The bounded synthetic benchmark is reproducible with `node scripts/benchmark-parser.cjs`. On Windows x64 / Node v22.17.0 / TypeScript 5.9.3, the final measured run reported 289.405 ms parser module initialization, 377.853 ms worker startup plus first small parse, 0.183 ms median warm direct small parse, and 0.647 ms median warm worker round trip. Subtracting those two warm medians estimates 0.464 ms communication/scheduling overhead; it is an approximate derived value, not an isolated transport measurement. Warm direct parse medians were 68.734 ms for 189,779 bytes / 40,000 visited AST nodes; 6.529 ms for a 262,144-byte malformed file / 1,500 nodes; 5.621 ms for a 262,144-byte deeply nested case / 257 visited before traversal truncation; and 72.035 ms for a 262,144-byte declaration-heavy case / 42,960 nodes. Output lists were capped and exposed truncation flags where relevant. Per-worker heap was not independently observable, so no parser-memory measurement is claimed. These single-machine microbenchmarks are feasibility evidence, not production latency guarantees.

For a future bounded analysis run, provisional starting limits are 500 JavaScript/TypeScript files, 10 MiB aggregate source, 60 seconds total run time, 2.5 seconds per file, and the existing 256 KiB per-file ceiling; retain the 200,000 AST node and depth-256 traversal caps. These values are proposed for M6.2 evaluation, not implemented run limits. Future analysis must report expected, analyzed, and skipped file counts with explicit reasons and an incomplete-coverage indicator; it must not silently omit an indexed source file. M6.1 does not create analysis runs, persist results, resolve modules, or change indexing success behavior.

Future dependency exploration should retain an accessible, keyboard-usable dependency list alongside a bounded interactive visual graph. The visual graph is a future presentation capability, not part of this parser spike.

## Bounded file selection and content validation

`src/lib/indexing/file-selection.ts` validates normalized relative POSIX paths, classifies files, detects common languages, and excludes symlinks, submodules, generated/dependency paths, known binary extensions, oversized files, and credential-oriented paths. Retrieved bytes are size-checked, rejected when binary or invalid UTF-8, screened for a conservative set of known secret formats, and SHA-256 hashed in their original byte form only when accepted. UTF-8 BOMs are preserved so stored text round-trips to the hashed bytes. Default limits are 10,000 tree entries, 1,000 selected blobs, 256 KiB per file, and 20 MiB aggregate selected content. Per-file oversize is a counted file exclusion; tree, selected-blob, aggregate-size, or malformed-tree limit outcomes fail the selection for the whole job. The worker fetches blobs with concurrency four and enforces a five-minute overall job deadline. Secret scanning is heuristic: unknown credentials may pass and benign text may match a known pattern. GitHub's unauthenticated REST quota can be consumed quickly by one blob request per file; rate-limit responses are surfaced safely, and file caps do not guarantee quota availability.

## Repository and indexing-job persistence

`src/lib/repositories/persistence.ts` upserts repository metadata by the unique GitHub repository ID and derives `canonical_full_name` as lowercase `owner/name`. `src/lib/indexing/persistence.ts` uses one PostgreSQL client transaction to perform that upsert and insert a `queued` indexing job with the requested ref, resolved commit SHA, `files_total = NULL`, and `files_processed = 0`. It relies on the existing partial unique index for active-job exclusion; only a violation of that named index maps to the typed `already_active` result. Other database failures return a generic typed failure without raw diagnostics. This persistence milestone does not start jobs or alter successful snapshots.

`src/lib/indexing/lifecycle.ts` implements database job lifecycle primitives. Claims use one transaction and a `FOR UPDATE SKIP LOCKED` query to atomically move the oldest queued job to running. File totals can be initialized once; batches insert parameterized file rows and advance progress in the same transaction after locking and validating the running job. Completion requires all selected files to be accounted for. Failure and interruption use fixed allowlisted error codes/messages, and failed-job file rows are retained. All mutations are conditional on the current state and progress bounds; rollback failures discard the checked-out client. Recovery accepts only a caller-supplied session that confirms an already-acquired worker lock and performs the recovery update on that same session. It does not change the migration; application reads still must use successful snapshots so a failed attempt cannot displace the previous successful snapshot.

`src/lib/indexing/worker.ts` coordinates the GitHub client, file-selection policy, and lifecycle operations in one bounded process. It obtains a dedicated PostgreSQL session, takes a two-key advisory lock, performs interrupted-job recovery only after acquiring the lock, and checks lock ownership during operation. All worker lifecycle queries and transactions reuse this lock-owning client; if the session is lost, database writes through it fail instead of continuing on another pooled session. On detected lock loss the worker aborts active GitHub requests, stops claims, skips a stale failure transition, and leaves the running job for the next lock owner to recover. Initialization is idempotent within the process. SIGINT/SIGTERM stop new claims, let an active job drain within its deadline, and release the lock. Each job is pinned to its stored commit SHA. Accepted blobs are hashed and persisted in transactional batches; filtered blobs still advance progress. Failures use fixed lifecycle codes, retain already committed partial rows, and do not alter the previous successful snapshot.

PostgreSQL integration tests are opt-in through `npm run test:integration` and a required `REPOCOMPASS_TEST_DATABASE_URL`. They accept only a database named `repocompass_test`, do not load `.env.local` or fall back to `DATABASE_URL`, compare with `DATABASE_URL` if provided in the process, verify the connected database and expected tables, and clean only UUID-scoped fixtures. See `db/migrations/README.md` for isolated database setup and the command. The suite covers real advisory-lock exclusion, `SKIP LOCKED` and concurrent claims, transactional rollback, lifecycle transitions/progress, lock-gated recovery, previous-snapshot preservation, repository/job keyset pagination, active-job lookup, and file-tree/content snapshot visibility. The user reports that all 11 tests in the Milestone 5.1 suite passed in 1.34 seconds after correcting pagination test isolation. For Milestone 5.2, the user confirms all integration tests passed, but did not provide the exact count or duration. User-run HTTP smoke tests returned the expected tree and `Hello World!\n` file-content results for `octocat/Hello-World`; neither response exposed hashes. Codex's default suite remains database-free and its checks do not perform live integration tests.

`src/instrumentation.ts` dynamically starts the worker only for the Next.js Node.js server runtime and skips tests and production-build phases. The worker remains in-process rather than a separate service, so deployment must use a persistent Node.js runtime; serverless runtimes that may terminate work are unsupported.

## Safety and limits

- Treat repository contents as untrusted input and never execute them.
- Enforce configurable limits for repository/file count, total fetched bytes, individual file size, and indexing duration.
- Exclude binary and common generated or vendored paths from source analysis.
- Validate GitHub repository URLs and restrict fetching to the intended public GitHub source to avoid arbitrary URL fetching.
- Preserve paths and source locations with extracted facts so explanations and dependency edges can be checked against repository evidence.

## M6 analysis lifecycle refinements

Future analysis runs must reference one successful indexing snapshot and be identified by their own `analysisRunId`. A status/discovery response may select a published run, but every subsequent analysis result read must explicitly carry both `snapshotId` and `analysisRunId`; it must not silently follow a newer run or snapshot. Analysis failure must not change indexing state or the files visible from an already-successful snapshot.

The first dependency experience should be an accessible, searchable/list-based dependency view; a lightweight bounded visual graph is a final-demo enhancement. A future JSON-only alias resolver may read a strictly bounded JSON path-alias field, but must not import or execute repository configuration. Any persisted internal-resolution state must be constrained to agree with the presence of a valid target file in the same snapshot. Treat `import`/export/dynamic-import syntax as references, not proof of runtime loading; a `require` identifier may be shadowed and must not be presented as semantically certain without scope analysis.

## Explicitly deferred

Redis, BullMQ, pgvector, separate microservices, private repository access, execution-flow tracing, generated architecture diagrams, characterization-test assistance, and bug-investigation workflows are deferred. Add infrastructure only when measured product or operational needs justify it. The in-process runner may later be extracted behind a job interface if reliability or scale requires a separate worker. Optional source-level alias mapping is a bounded JSON-only stretch goal; project code/configuration is never executed to discover aliases.

## Local development

For local setup, use Node.js 22.12 or newer and npm. The root `README.md` documents dependency installation, `.env.local` setup for `DATABASE_URL`, the Next.js development server (`npm install`, then `npm run dev`), and opt-in PostgreSQL integration tests. Available package scripts are `dev`, `build`, `start`, `lint`, `test`, `test:watch`, `test:integration`, and `typecheck`. The database health route is `/api/health/database`; `/api/health` checks application liveness without requiring PostgreSQL.

The initial schema is applied explicitly with `psql` as documented in `db/migrations/README.md`; application startup and build do not run migrations. Keep credentials in the ignored local environment file. Local development does not require Redis, BullMQ, pgvector, or an AI-provider credential. The worker starts with the Next.js Node.js server process; run it on a persistent runtime, not a serverless environment that may terminate background work.
