# RepoCompass Architecture

## Purpose

This document records the initial architecture for RepoCompass's one-month Repository Understanding MVP. It is a living decision record and should be updated when the architecture changes.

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

The first schema should cover repositories, indexing jobs/status, files, detected languages, symbols, imports/dependency edges, and evidence references for explanations. Exact tables and indexes will be refined during implementation and documented alongside migrations. Search should use PostgreSQL capabilities initially; a separate search engine or vector store is not part of the MVP.

## PostgreSQL connection boundary

The application uses the `pg` driver through one lazily initialized, reusable `Pool` in `src/lib/db/pool.ts`. It reads its connection string exclusively from `DATABASE_URL`, uses a small bounded pool and a connection timeout, and runs only in the Next.js Node.js runtime. The database health route performs a read-only `SELECT 1`; it returns generic availability status and never exposes connection details or raw errors. The existing app health endpoint remains independent of database availability.

Local credentials belong in the ignored root `.env.local`; `.env.example` contains only a fake password placeholder and the expected local database/user/host/port. No tables or schemas are created in the connectivity milestone. Future schema changes belong in numbered SQL migrations under `db/migrations/`, applied explicitly with `psql` and stop-on-error enabled. No ORM or migration framework is part of this plan.

## Safety and limits

- Treat repository contents as untrusted input and never execute them.
- Enforce configurable limits for repository/file count, total fetched bytes, individual file size, and indexing duration.
- Exclude binary and common generated or vendored paths from source analysis.
- Validate GitHub repository URLs and restrict fetching to the intended public GitHub source to avoid arbitrary URL fetching.
- Preserve paths and source locations with extracted facts so explanations and dependency edges can be checked against repository evidence.

## Explicitly deferred

Redis, BullMQ, pgvector, separate microservices, private repository access, execution-flow tracing, generated architecture diagrams, characterization-test assistance, and bug-investigation workflows are deferred. Add infrastructure only when measured product or operational needs justify it. The in-process runner may later be extracted behind a job interface if reliability or scale requires a separate worker.

## Local development

Once implementation begins, the intended local setup is Node.js with the repository's package manager plus a local PostgreSQL instance (native or Docker). The application will load its database connection from an environment file, apply schema migrations, and run the Next.js development server. The exact commands and required environment variables must be added here and to the root README when package scripts and migrations exist. Local development should not require Redis, BullMQ, or an AI-provider credential; provider-dependent explanations can use a documented development stub until a provider is selected.
