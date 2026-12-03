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

The production server was stopped after the local HTTP check. No database-backed checks apply yet.

### Coverage notes

Record representative repositories and languages, expected versus observed results, failures, and known gaps. Do not claim a check passed unless it was run and its result was observed.

| Date | Prompt / task | Codex capabilities used | Checks and results | Follow-up / links |
|---|---|---|---|---|
| 2026-12-03 | Validate the GitHub URL parser and REST client. | Focused Vitest, full Vitest suite, ESLint, TypeScript, and Next.js production build. | `npm test -- src/lib/github/repository-url.test.ts src/lib/github/client.test.ts` passed: 2 files, 47 tests. `npm test` passed: 4 files, 50 tests. `npm run lint`, `npm run typecheck`, and `npm run build` passed. Coverage includes URL manipulation, `.git`, refs, fixed API host, metadata and missing refs, tree parsing/truncation, rate limits, redirect rejection, timeout during fetch and body read, malformed responses, network errors, and upstream 5xx. | No database or external GitHub request was made; all GitHub calls were mocked. |

- 2026-12-03: `npm test -- src/lib/indexing/persistence.test.ts` passed (1 file, 6 tests); `npm test` passed (5 files, 56 tests); `npm run lint`, `npm run typecheck`, and `npm run build` passed. Persistence tests use a mocked transaction client; no database connection was made. Coverage includes repository insert/upsert, normalized canonical names, queued job values, parameterized SQL, active-index conflict rollback, generic database error sanitization, and rollback after job insertion failure.
- 2026-12-03: After persistence hardening, `npm test -- src/lib/indexing/persistence.test.ts` passed (1 file, 17 tests); `npm test` passed (5 files, 67 tests); `npm run lint`, `npm run typecheck`, and `npm run build` passed. New cases cover zero, negative, fractional, NaN, infinite, and unsafe IDs before connection; exact decimal-string binding at `Number.MAX_SAFE_INTEGER`; rollback failure with client discard; and canonical-name uniqueness conflict rollback. The tests remain mocked and do not prove live PostgreSQL constraint or concurrency behavior.

## Stage 5 — Review

### Objective

Review implementation quality, security boundaries, reliability, usability, and alignment with the one-month MVP.

### Evidence log

| Date | Review scope / prompt | Codex capabilities or reviewers | Findings by priority | Resolutions / links |
|---|---|---|---|---|
| 2026-12-03 | Review the initial scaffold, lockfile consistency, ignore and environment files, setup instructions, app routes, test/tooling configuration, TypeScript/Next.js/ESLint configuration, and Stage 3 evidence; investigate the three reported extraneous packages. | Local source/config review, installed Next.js documentation review, npm dependency-tree and lockfile inspection, npm dry-run checks, and lint/test/type checks. | No blocking correctness or safety issues found. The lockfile root matches `package.json`. Next.js documents ESLint 10 support but notes bundled plugins may still emit peer warnings; npm install dry runs emit these warnings and succeed, while lint passes. `@img/sharp-wasm32` is an optional Sharp platform package brought in through Next.js's optional `sharp` dependency; `@emnapi/runtime` and `tslib` support that WASM package. They are optional/transitive artifacts, not declared RepoCompass dependencies. | No scaffold/package change recommended. If warning-free installation becomes a priority, consider ESLint 9 until the bundled plugin peer ranges include ESLint 10. `npm install --dry-run --ignore-scripts --no-audit --no-fund` and `npm ci --dry-run --ignore-scripts --no-audit --no-fund` exited successfully. `npm run lint`, `npm test` (1 test passed), `npm run typecheck`, and `git diff --check` passed. Next.js had appended its generated agent guidance to `AGENTS.md` during the earlier build; retained as intended. |
| 2026-12-03 | Final review of pending Milestone 2 changes, including the corrected architecture status/setup notes, migration, persistence, GitHub client, tests, and Evidence Pack. | Source and staged-diff inspection, secret-pattern scan of intended files, Vitest, ESLint, TypeScript, Next.js production build, and Git whitespace/status checks. | No confirmed code or schema defects; active-job constraint, transaction behavior, ID validation, and successful-snapshot preservation agree with the migration. Worker, ingestion routes, file fetching, analysis, and UI remain unimplemented. No database connection or real GitHub request was made. | `npm test` passed (5 files, 67 tests); `npm run lint`, `npm run typecheck`, `npm run build`, and staged `git diff --cached --check` passed. Staged files were limited to the approved Milestone 2 paths; secret-pattern scan found no matches. |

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
| — | Not started. | — | — | — |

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
