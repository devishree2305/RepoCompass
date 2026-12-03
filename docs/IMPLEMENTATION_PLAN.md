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
- **Planned:** add the indexing worker/runner, bounded source-file retrieval, supported-file filtering, file snapshot persistence, progress updates, and failure recovery.
- **Planned:** add API routes to submit and inspect indexing requests, with clear responses for invalid/nonexistent repositories, GitHub errors, duplicate active jobs, and interrupted work.
- **Planned:** enforce documented limits on file count, per-file and aggregate size, and total indexing work.

### 3. JavaScript and TypeScript analysis — **Planned**

- Define a language-neutral analyzer contract and shared analysis pipeline.
- Detect file languages and likely entry points.
- Extract JavaScript and TypeScript symbols and imports.
- Persist import/dependency edges with file and source-location evidence.
- Keep extension points clear for future analyzers without implementing other languages now.

### 4. Repository exploration and dependency mapping — **Planned**

- Present the repository directory and file tree from a successful indexed snapshot.
- Show language composition and likely entry points.
- Let users inspect files and navigate import/dependency relationships.
- Provide useful empty, loading, and indexing states.

### 5. Search and evidence-grounded explanations — **Planned**

- Search file paths and extracted symbols using PostgreSQL.
- Define a provider-neutral explanation interface and a replaceable adapter boundary.
- Supply relevant indexed evidence to the explanation use case and expose evidence references in results.
- Avoid choosing or binding to a specific AI provider as part of the initial architecture.

### 6. Test, review, and release readiness — **In progress**

- **Completed to date:** focused mocked tests for GitHub URL/client behavior and transactional persistence, plus scaffold and database connectivity checks. See the dated outcomes in `docs/EVIDENCE_PACK.md`; tests do not yet exercise a complete ingestion workflow or live persistence concurrency.
- **Planned:** test ingestion limits and state transitions, analyzers, dependency extraction, search, and evidence references.
- Exercise representative JavaScript and TypeScript repositories and document coverage gaps.
- Review security boundaries, failure states, query performance, and persistent-runtime assumptions.
- Prepare deployment instructions for a persistent Node.js host and PostgreSQL.
- Record implementation, tests, review, deployment, and automation evidence as the work occurs.

## One-month sequencing

Use four weekly checkpoints: foundation and ingestion; analysis and persistence; exploration, search, and explanations; then hardening and deployment. Reassess scope at each checkpoint. Preserve the MVP priorities and defer work that would require new infrastructure or expand beyond repository understanding.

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

Available package scripts in `package.json` are `npm run dev`, `npm run build`, `npm start`, `npm run lint`, `npm test`, `npm run test:watch`, and `npm run typecheck`. Run the quality checks with `npm run lint`, `npm test`, `npm run typecheck`, and `npm run build`.

The GitHub URL parser/API client and transactional repository/job persistence exist, but the worker, ingestion routes, file fetching, analysis, and UI are not yet implemented. Local baseline development does not require Redis, BullMQ, pgvector, or an AI-provider key. Deploy the eventual in-process indexing runner on a persistent Node.js runtime, not a serverless runtime that may terminate background work.
