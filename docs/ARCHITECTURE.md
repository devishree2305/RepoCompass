# RepoCompass Architecture

## Purpose

This document records the initial architecture for RepoCompass's one-month Repository Understanding MVP. It is a living decision record and should be updated when the architecture changes.

## Implementation status

The implemented scaffold provides the Next.js homepage and health endpoints, PostgreSQL connectivity, the initial schema migration, strict GitHub repository URL/ref validation, a GitHub REST client for public repository metadata/commit/tree retrieval, and transactional repository upsert plus queued indexing-job creation. The indexing worker, ingestion API routes, repository file retrieval and exploration UI, language analysis, search, and AI explanations remain planned; the architecture and data-flow sections below describe the intended MVP where those capabilities are not yet implemented.

## MVP behavior

The application accepts a public GitHub repository, indexes a bounded set of files, and lets a developer explore its structure, language mix, likely entry points, JavaScript/TypeScript imports and dependencies, and searchable files or symbols. It can provide file and module explanations grounded in indexed source evidence.

## Technology choices

- **Web application:** Next.js, React, and TypeScript.
- **Runtime:** Node.js on a persistent runtime. The initial in-process indexing runner requires the application process to remain alive; serverless runtimes that may stop background work are not suitable for this design.
- **Persistence:** PostgreSQL for repository metadata, indexing jobs and progress, file and symbol records, imports/dependencies, and evidence references.
- **Repository source:** Public GitHub metadata and file content, subject to bounded ingestion limits.
- **Analysis:** A language-neutral analyzer contract with JavaScript and TypeScript implementations first. Shared pipeline behavior handles discovery, normalization, persistence, and progress; language-specific analyzers extract language signals, entry-point indicators, symbols, and imports.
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

## Initial data concepts

The initial schema covers repositories, indexing jobs/status, and job-scoped file snapshots. Later schema milestones can add detected symbols, imports/dependency edges, and evidence references for explanations alongside the implementation that needs them. Search should use PostgreSQL capabilities initially; a separate search engine or vector store is not part of the MVP.

### Initial repository snapshot schema

The first version-controlled schema is in `db/migrations/0001_create_repository_index_tables.sql`. It creates:

- `repositories`, uniquely identified by the GitHub repository ID and a normalized full name.
- `indexing_jobs`, with `queued`, `running`, `succeeded`, and `failed` states. A partial unique index allows at most one queued/running job per repository.
- `repository_files`, with a unique path per job snapshot, normalized extension metadata, a constrained file type (`source`, `config`, `documentation`, or `other`), detected language, and optional bounded text content plus SHA-256.

Application-generated UUIDs are used; no database UUID extension is required. Files reference indexing jobs, and jobs reference repositories. Both foreign keys cascade on delete, so deleting a repository removes its jobs and their files. Failed-job file rows are retained for diagnosis. Application reads must select files through successful jobs only. The active snapshot is the successful job with the greatest `finished_at` (using a stable ID tie-breaker), so a later failed attempt does not displace it. Extensions are lowercase with a leading dot; extensionless files use `NULL`.

Only eligible, bounded text is stored in PostgreSQL; binary, generated, vendored, oversized, and excluded content is not stored as source text. Ingestion must enforce aggregate and per-file limits and validate normalized relative paths. The migration is applied explicitly with `psql`, stop-on-error, and single-transaction mode as described in `db/migrations/README.md`; it is not run by application startup. These tables do not yet implement ingestion or analysis.

## PostgreSQL connection boundary

The application uses the `pg` driver through one lazily initialized, reusable `Pool` in `src/lib/db/pool.ts`. It reads its connection string exclusively from `DATABASE_URL`, uses a small bounded pool and a connection timeout, and runs only in the Next.js Node.js runtime. The database health route performs a read-only `SELECT 1`; it returns generic availability status and never exposes connection details or raw errors. The existing app health endpoint remains independent of database availability.

Local credentials belong in the ignored root `.env.local`; `.env.example` contains only a fake password placeholder and the expected local database/user/host/port. No tables or schemas are created in the connectivity milestone. Future schema changes belong in numbered SQL migrations under `db/migrations/`, applied explicitly with `psql` and stop-on-error enabled. No ORM or migration framework is part of this plan.

## GitHub API client boundary

`src/lib/github/repository-url.ts` parses only HTTPS repository-root URLs on `github.com`; repository refs are a separate bounded input. `src/lib/github/client.ts` uses Node's built-in `fetch` to call only fixed `api.github.com` endpoints for public repository metadata, commit resolution, and a recursive tree pinned to the resolved commit. It rejects redirects, applies a request timeout, validates response shapes, reports sanitized typed errors, and carries retry timing from GitHub rate-limit headers. A truncated tree is rejected so callers cannot mistake an incomplete tree for a complete repository snapshot. Fetch is injectable for deterministic tests. This client does not download file contents, persist records, create jobs, or implement the indexing runner.

## Repository and indexing-job persistence

`src/lib/repositories/persistence.ts` upserts repository metadata by the unique GitHub repository ID and derives `canonical_full_name` as lowercase `owner/name`. `src/lib/indexing/persistence.ts` uses one PostgreSQL client transaction to perform that upsert and insert a `queued` indexing job with the requested ref, resolved commit SHA, `files_total = NULL`, and `files_processed = 0`. It relies on the existing partial unique index for active-job exclusion; only a violation of that named index maps to the typed `already_active` result. Other database failures return a generic typed failure without raw diagnostics. This persistence milestone does not start jobs or alter successful snapshots.

## Safety and limits

- Treat repository contents as untrusted input and never execute them.
- Enforce configurable limits for repository/file count, total fetched bytes, individual file size, and indexing duration.
- Exclude binary and common generated or vendored paths from source analysis.
- Validate GitHub repository URLs and restrict fetching to the intended public GitHub source to avoid arbitrary URL fetching.
- Preserve paths and source locations with extracted facts so explanations and dependency edges can be checked against repository evidence.

## Explicitly deferred

Redis, BullMQ, pgvector, separate microservices, private repository access, execution-flow tracing, generated architecture diagrams, characterization-test assistance, and bug-investigation workflows are deferred. Add infrastructure only when measured product or operational needs justify it. The in-process runner may later be extracted behind a job interface if reliability or scale requires a separate worker.

## Local development

For local setup, use Node.js 22.12 or newer and npm. The root `README.md` documents dependency installation, `.env.local` setup for `DATABASE_URL`, and the Next.js development server (`npm install`, then `npm run dev`). Available package scripts are `dev`, `build`, `start`, `lint`, `test`, `test:watch`, and `typecheck`. The database health route is `/api/health/database`; `/api/health` checks application liveness without requiring PostgreSQL.

The initial schema is applied explicitly with `psql` as documented in `db/migrations/README.md`; application startup and build do not run migrations. Keep credentials in the ignored local environment file. Local development does not require Redis, BullMQ, pgvector, or an AI-provider credential. Deploy the eventual in-process indexing runner on a persistent Node.js runtime, not a serverless environment that may terminate background work.
