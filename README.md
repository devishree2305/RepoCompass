# RepoCompass

RepoCompass helps developers understand undocumented and unfamiliar software repositories. The application includes a Next.js homepage, health endpoints, GitHub repository fetching and selection primitives, and an in-process worker that processes queued repository indexing jobs. The job submission API, repository exploration UI, and code analysis are not implemented yet.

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

## Checks

```powershell
npm run lint
npm test
npm run typecheck
```

The optional PostgreSQL integration suite is separate from `npm test` and requires a dedicated, migrated `repocompass_test` database plus `REPOCOMPASS_TEST_DATABASE_URL`. Follow the isolation and setup instructions in [`db/migrations/README.md`](db/migrations/README.md) before running `npm run test:integration`. Do not point it at the development database. On 2026-12-06, the user reported manually running all six live PostgreSQL 19 integration tests successfully in 1.12 seconds; development database row counts remained 0/0/0 before and after. This live suite is not part of the default checks and was not executed by Codex.

## Persistent Node.js runtime

Build and start the production server with:

```powershell
npm run build
npm start
```

Deploy this app on a persistent Node.js runtime. The in-process indexing worker must not run in a serverless environment that may terminate the process between requests. It acquires a PostgreSQL advisory lock, recovers interrupted jobs, and then processes queued jobs. No indexing submission API is available yet.
