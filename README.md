# RepoCompass

RepoCompass helps developers understand undocumented and unfamiliar software repositories. The initial application scaffold contains a Next.js homepage and a health-check endpoint; repository ingestion and analysis are not implemented yet.

## Requirements

- Node.js 22.12 or newer (the project is configured for Node.js 22.12.0).
- npm.

## Run locally

```powershell
npm install
npm run dev
```

Open <http://localhost:3000> for the homepage and <http://localhost:3000/api/health> for the health check.

## PostgreSQL connection

The database health endpoint uses the local PostgreSQL connection string from `DATABASE_URL`. Create the ignored local environment file and replace its fake password placeholder with your PostgreSQL user's password:

```powershell
Copy-Item .env.example .env.local
notepad .env.local
```

Keep the real password in `.env.local`; do not put it in `.env.example` or another committed file. `.env.local` is ignored by Git. If the password contains reserved URL characters, percent-encode them in the connection string.

With PostgreSQL running and `.env.local` configured, start the app with `npm run dev` and open <http://localhost:3000/api/health/database>. It performs a read-only `SELECT 1` check and returns only a generic available/unavailable status. The existing `/api/health` endpoint remains an application liveness check and does not depend on PostgreSQL.

No application tables or schema are created by this scaffold. Future schema changes will be stored as numbered SQL files under `db/migrations/` and applied explicitly with PostgreSQL's `psql` client.

## Checks

```powershell
npm run lint
npm test
npm run typecheck
```

## Persistent Node.js runtime

Build and start the production server with:

```powershell
npm run build
npm start
```

Deploy this app on a persistent Node.js runtime. The planned in-process indexing work must not run in a serverless environment that may terminate the process between requests.
