# RepoCompass

RepoCompass helps developers understand undocumented and unfamiliar software repositories. The application includes a Next.js homepage, health endpoints, public GitHub repository submission and read APIs, GitHub fetching and selection primitives, and an in-process worker that processes queued indexing jobs. Repository exploration UI and code analysis are not implemented yet.

## Requirements

- Node.js 22.12 or newer (the project is configured for Node.js 22.12.0).
- npm.

## Run locally

```powershell
npm install
npm run dev
```

Open <http://localhost:3000> for the homepage and <http://localhost:3000/api/health> for the health check. To run the indexing worker, configure PostgreSQL and apply the initial schema as described below before starting the app. The worker starts from Next.js instrumentation in the Node.js server runtime.

## PostgreSQL connection

The database health endpoint uses the local PostgreSQL connection string from `DATABASE_URL`. Create the ignored local environment file and replace its fake password placeholder with your PostgreSQL user's password:

```powershell
Copy-Item .env.example .env.local
notepad .env.local
```

Keep the real password in `.env.local`; do not put it in `.env.example` or another committed file. `.env.local` is ignored by Git. If the password contains reserved URL characters, percent-encode them in the connection string.

With PostgreSQL running and `.env.local` configured, start the app with `npm run dev` and open <http://localhost:3000/api/health/database>. It performs a read-only `SELECT 1` check and returns only a generic available/unavailable status. The existing `/api/health` endpoint remains an application liveness check and does not depend on PostgreSQL.

The initial tables are defined in `db/migrations/0001_create_repository_index_tables.sql`. Apply the migration explicitly using the instructions in `db/migrations/README.md`; application startup does not run migrations. Future schema changes will also use numbered SQL files under `db/migrations/`.

## Submit a repository

`POST /api/repositories` accepts a JSON object with a public GitHub repository URL and an optional ref:

```json
{"repositoryUrl":"https://github.com/facebook/react","ref":"main"}
```

The endpoint returns `202 Accepted` with a queued job ID, resolved commit SHA, initial progress, and a status URL at `/api/indexing-jobs/{jobId}`. It rejects active duplicate jobs with `409`; once a previous job is terminal, another submission creates a new indexing attempt. Request validation, GitHub calls, persistence, and the background worker do not wait for indexing completion inside the submission request.

## Repository and indexing status APIs

- `GET /api/repositories?limit=20&cursor=...` lists repositories with metadata, any active job summary, and the latest successful snapshot summary.
- `GET /api/repositories/{repositoryId}` returns the same summary for one UUID repository ID.
- `GET /api/repositories/{repositoryId}/indexing-jobs?limit=20&cursor=...` returns that repository's indexing history.
- `GET /api/indexing-jobs/{jobId}` returns job status, timestamps, progress, repository identity, and a fixed safe failure code/message when failed.

List and history use deterministic keyset pagination (default 20, maximum 50). Cursors preserve PostgreSQL microsecond timestamp precision. These read APIs use `Cache-Control: no-store`, expose only allowlisted metadata, and never return indexed source content or raw database diagnostics. Unknown file totals report `progressPercent: null`; a succeeded zero-file job reports 100%.

## Checks

```powershell
npm run lint
npm test
npm run typecheck
```

The optional PostgreSQL integration suite is separate from `npm test` and requires a dedicated, migrated `repocompass_test` database plus `REPOCOMPASS_TEST_DATABASE_URL`. Follow the isolation and setup instructions in [`db/migrations/README.md`](db/migrations/README.md) before running `npm run test:integration`. Do not point it at the development database. On 2026-12-06, the user reported manually passing all eight PostgreSQL integration tests in 1.56 seconds; both databases started with zero repositories, jobs, and files. After end-to-end verification, the dedicated test database contained one repository, one job, and one file while the development database remained at 0/0/0. Codex did not run the live suite; it remains outside the default test command.

The user also reported a local production-server smoke run against `repocompass_test` at `127.0.0.1:3001`: application and database health checks passed, and all five repository submission/read API operations succeeded for public repository `octocat/Hello-World`. The job progressed from queued to succeeded with 1/1 files processed and 100% progress. See the Evidence Pack for reported identifiers and run details. This was local validation, not a public deployment. The API currently has no user authentication or per-user quota; any public deployment needs an explicit abuse/security policy, and the submission limiter remains shared and process-local.

## Persistent Node.js runtime

Build and start the production server with:

```powershell
npm run build
npm start
```

Deploy this app on a persistent Node.js runtime. The in-process indexing worker must not run in a serverless environment that may terminate the process between requests. It acquires a PostgreSQL advisory lock, recovers interrupted jobs, and then processes queued jobs. GitHub REST API quota and the process-local shared submission limiter remain deployment constraints.
