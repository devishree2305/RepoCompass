# RepoCompass

[![CI](https://github.com/devishree2305/RepoCompass/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/devishree2305/RepoCompass/actions/workflows/ci.yml)

RepoCompass helps developers understand unfamiliar or undocumented public GitHub repositories. It combines a versioned source snapshot with source exploration, JavaScript/TypeScript static analysis, dependency visualization, three-mode search and evidence-grounded AI explanations with source citation navigation. Bounded indexing and analysis workers, snapshot-pinned APIs, owner-only hosted mutations and durable quota accounting support a practical, inspectable demonstration. Analysis coverage is explicit, and unsupported language constructs or path aliases may remain unresolved. Detailed milestone history and prior review limitations are preserved in the linked evidence and implementation records.

## Live demonstration and judge resources

The owner selected the stable M10 release for competition submission. M11 Logic Explorer and M12 Java and Spring Boot support are planned future enhancements.

**[Open RepoCompass](https://repocompass-uj6b.onrender.com/)** and explore the existing ShopLedger snapshot. On December 20, independent ChatGPT-assisted verification observed successful indexing (22/22 files), published partial analysis, source and symbol exploration, dependency visualization and all three searches. The owner separately reported successful login, worker startup and a narrower live Explain test following an insufficient-evidence response. The exact generated answer and citations were not supplied.

- [Evaluator demonstration guide](docs/DEMO_GUIDE.md)
- [Hosted acceptance and remaining gates](docs/M10_HOSTED_ACCEPTANCE.md)
- [Challenge Evidence Pack](docs/EVIDENCE_PACK.md) and [Model Usage](docs/MODEL_USAGE.md)
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md), [deployment runbook](docs/DEPLOYMENT.md) and [Render configuration](docs/M10_RENDER_SETUP.md)

Public visitors can explore indexed snapshots and search. Repository indexing and live Explain are owner-only. Render Free may suspend when idle or restart, and the database expires after 30 days. JavaScript/TypeScript static analysis has explicit coverage limits. Hosted functional smoke is accepted with operational, security and accessibility gates still open.

## Architecture

![System architecture](docs/diagrams/system-architecture.svg)

See the [architecture documentation](docs/ARCHITECTURE.md) for ingestion, analysis, explanations and operational limits.

## Requirements

- Node.js 22.12 or newer (the project is configured for Node.js 22.12.0).
- npm.

## Run locally

```powershell
npm ci
npx next dev --hostname 127.0.0.1
```

Open <http://127.0.0.1:3000> and check <http://127.0.0.1:3000/api/health>. Before starting the worker, configure PostgreSQL and apply migrations 0001–0003. To enable local submission and Explain, explicitly set `REPOCOMPASS_ALLOW_LOCAL_MUTATIONS=true` in ignored `.env.local` with both owner settings absent. Bind only to loopback as shown and never forward this listener. Host and Origin cannot authenticate network peers. The worker starts from Next.js instrumentation in the Node.js server runtime.

The Overview page accepts a public GitHub repository URL and an optional branch, tag, or commit ref. Successful submissions navigate to the repository page while indexing continues in the background. The Repositories page loads real repository metadata from the read API and supports cursor-based pagination. Repository dashboards show the current job, requested ref, resolved commit, progress, timestamps, latest successful snapshot, and paginated indexing history. Active jobs are polled sequentially about every 1.5 seconds; transient failures back off to at most 8 seconds. Monitoring stops on completion, unmount, job change, or after 10 minutes. A monitoring timeout only pauses the browser monitor and never marks a job failed. Failed or in-progress attempts do not replace the latest successful snapshot.

The user reported successful browser submission and indexing of `octocat/Spoon-Knife` on December 7, 2026: default branch `main`, 3/3 files processed, 100% progress, succeeded status, and a latest successful snapshot. The user also reported that `Spoon-Knife` and `Hello-World` appeared in recent repositories. This verifies the completed browser flow; intermediate queued/running states were not reported as visually observed.

## Explore an indexed snapshot

From a repository dashboard, choose **Explore Codebase** to open its latest successful snapshot. The explorer pins every directory page and file-content request to that snapshot, even if a newer indexing attempt starts. Use the snapshot selector to explicitly switch to another successful attempt; switching clears the current tree and selection. Expand folders to load children, use each folder's independent **Load more** control for pagination, and select a file to view its indexed source. The viewer shows metadata and line numbers, preserves text and whitespace, and supports copying the source. Empty files are shown as empty; unavailable content has a separate error state.

The source viewer uses `prism-react-renderer` for syntax tokenization in supported JavaScript/TypeScript and common configuration/text formats. Unsupported languages, rendering errors, files over 64 KiB, and files over 5,000 lines use escaped plain text. Repository content is untrusted: it is rendered as React text and never executed or inserted as HTML. This UI reads the existing snapshot-pinned tree and content APIs; it does not access the filesystem or GitHub for file reads.

The user reports browser-testing the Spoon-Knife explorer on December 8, 2026: three indexed files were displayed; selecting `index.html` showed its HTML source, syntax highlighting, line numbers, and file metadata; and copying the source worked. The user also reports that the previously observed source-area scrolling issue was corrected and successfully retested. This browser report does not verify nested-directory pagination or switching among multiple snapshots.

The interface uses a compact compass-inspired brand mark and matching SVG app icon, a shorter Overview hero, improved secondary-text contrast, and distinct file/folder symbols. Commit SHAs in dashboard status, history, snapshot, and explorer views can be copied with an accessible button. The repository results page retains one page title rather than repeating it in the list section.

For Milestone 5.6, the user reports manually checking the updated desktop homepage, compass branding and favicon, compact hero, repository submission form, source explorer, CSS syntax highlighting, file metadata, copy controls, scrolling behavior, and the mobile homepage at a 400 px viewport. This report does not establish comprehensive mobile explorer or tablet behavior, keyboard accessibility, browser-console status, nested-directory browser pagination, or browser snapshot switching.

Manual exploration validation (not run as part of the default suite): use a successful snapshot with at least one directory containing more than 20 direct children and a second populated directory; expand both, page each independently, and confirm no duplicates or mixed paths. With two successful snapshots, open the older one, start or complete a newer indexing attempt, and verify the explorer remains pinned until explicitly switched. At desktop (~1440 px), tablet (~768 px), and mobile (~390 px), verify keyboard traversal, directory expand/collapse, horizontal source scrolling, vertical page scroll chaining, tree usability, copy feedback, and loading/error states.

## PostgreSQL connection

The database health endpoint uses the local PostgreSQL connection string from `DATABASE_URL`. Create the ignored local environment file and replace its fake password placeholder with your PostgreSQL user's password:

```powershell
Copy-Item .env.example .env.local
notepad .env.local
```

`GITHUB_TOKEN` is optional and server-side only. To use authenticated GitHub REST requests, replace its placeholder in `.env.local` with a least-privilege token that can read the public repositories you intend to index. Keep the token in `.env.local` or your deployment platform's secret store; never use a `NEXT_PUBLIC_` variable, commit the value, include it in logs, or send it from browser code. Remove the placeholder or leave the setting empty to retain unauthenticated public API access. The GitHub client sends a configured token only as a Bearer Authorization header to `https://api.github.com`; redirects remain rejected. Existing timeouts, response limits, rate-limit classification, and worker concurrency are unchanged.

For deployment, configure `GITHUB_TOKEN` as a server runtime secret in the persistent Node.js host. Do not place it in build-time public variables or client configuration. Authenticated quota is associated with the configured token; operators remain responsible for token rotation and GitHub rate-limit responses.

Keep the real password in `.env.local`; do not put it in `.env.example` or another committed file. `.env.local` is ignored by Git. If the password contains reserved URL characters, percent-encode them in the connection string.

With PostgreSQL running and `.env.local` configured, start the app with `npx next dev --hostname 127.0.0.1` and open <http://127.0.0.1:3000/api/health/database>. It performs a read-only `SELECT 1` check and returns only a generic available/unavailable status. The existing `/api/health` endpoint remains an application liveness check and does not depend on PostgreSQL. `/api/health/worker` reports recent worker lock ownership after recovery.

The repository/indexing tables are defined in `db/migrations/0001_create_repository_index_tables.sql`; M6.3 adds versioned analysis tables in `db/migrations/0002_create_analysis_tables.sql`. M9.4 adds `0003_create_admission_events.sql`. Apply each migration once, in order, using the protected `psql` instructions in `db/migrations/README.md`; application startup does not run migrations.

## Submit a repository

`POST /api/repositories` accepts a JSON object with a public GitHub repository URL and an optional ref:

```json
{"repositoryUrl":"https://github.com/facebook/react","ref":"main"}
```

The endpoint returns `202 Accepted` with a queued job ID, resolved commit SHA, initial progress, and a status URL at `/api/indexing-jobs/{jobId}`. Active duplicates return `409`. Production also rejects a previously successful commit and a full retained-job allocation with `409`. Failed attempts can be retried within capacity. Request validation, GitHub calls, persistence, and the background worker do not wait for indexing completion inside the submission request.

## Repository and indexing status APIs

- `GET /api/repositories?limit=20&cursor=...` lists repositories with metadata, any active job summary, and the latest successful snapshot summary.
- `GET /api/repositories/{repositoryId}` returns the same summary for one UUID repository ID.
- `GET /api/repositories/{repositoryId}/indexing-jobs?limit=20&cursor=...` returns that repository's indexing history.
- `GET /api/indexing-jobs/{jobId}` returns job status, timestamps, progress, repository identity, and a fixed safe failure code/message when failed.

List and history use deterministic keyset pagination (default 20, maximum 50). Cursors preserve PostgreSQL microsecond timestamp precision. These repository/job summary APIs use `Cache-Control: no-store`, expose only allowlisted metadata, and do not return indexed source content or raw database diagnostics. Unknown file totals report `progressPercent: null`; a succeeded zero-file job reports 100%.

`GET /api/repositories/{repositoryId}/files/tree` returns direct children from the latest successful snapshot. Optional `path` selects a relative directory, `snapshotId` pins expansion to the same successful snapshot, and `limit`/`cursor` paginate children (default 20, maximum 50). The cursor is bound to the repository, snapshot, and directory; include the returned `snapshot.id` as `snapshotId` when continuing. Directory entries are deduplicated and sorted before file entries. File entries include ID, path, language, extension, type, byte size, and entry-point status. No source content or hash is returned. A repository with no successful snapshot returns an empty child list and `snapshot: null`; an empty successful snapshot includes its snapshot metadata.

`GET /api/repositories/{repositoryId}/files/{fileId}?snapshotId={jobId}` returns the selected file's metadata and stored content from that exact successful snapshot. The snapshot must belong to the requested repository; older successful snapshots remain readable while a newer attempt is active or has failed. Empty strings are valid file content, while missing, null, or over-256-KiB content returns a generic `404`. The size limit is checked in bytes. Content is returned as a JSON string and is never interpreted or executed. The endpoint does not retrieve content from GitHub or the filesystem, and it does not return content hashes. Responses use `Cache-Control: no-store`.

## Static parser feasibility spike

The M6.1–M6.2 analysis foundation uses the pinned TypeScript 5.9.3 Compiler API through `createSourceFile`, behind a replaceable parser interface. It extracts bounded syntactic declarations and import/export/require references with UTF-16 source ranges, resolves relative references only against a supplied snapshot manifest, and builds an in-memory file-level dependency summary. Coverage is incomplete when any file/reference is skipped, partial, unresolved, ambiguous, unsupported, or depends on bare-specifier configuration context, so observed cycles are not presented as proof that no other cycles exist. It does not type-check, load `tsconfig` or package metadata, execute repository code, read repository paths from disk, persist results, or affect indexing. The bounded Node worker-thread parser prototype is not started by Next.js or integrated into ingestion.

Reproduce the bounded synthetic benchmark with `node scripts/benchmark-parser.cjs`. The recorded Windows x64 / Node 22.17.0 run measured 289 ms parser initialization, 378 ms worker startup plus first small parse, 0.647 ms warm small worker round trip, and an estimated 0.464 ms communication/scheduling overhead after subtracting the warm direct parse. Near-limit direct warm medians were 5.6–72.0 ms across malformed, deep, declaration-heavy, and ordinary cases (details in `docs/ARCHITECTURE.md`). The existing 256 KiB per-file ingestion cap is retained. Proposed analysis-run limits are provisional and require further production/load measurement; complete analysis must report skipped files and incomplete coverage rather than omit them silently. TypeScript is a runtime dependency for production parsing; no new package was added. The production-only clean install has not been verified because npm's offline cache did not contain registry metadata needed by attempted installs. Linux behavior is also unverified.

The parser's source ranges use zero-based UTF-16 offsets and one-based UTF-16 columns/lines, with exclusive end offsets. References are syntactic, not proof of runtime dependencies. Existing language labels are present, but entry-point detection remains unimplemented.

## Static analysis worker

M6.3 persists M6.2 analysis output using `analysis_runs`, `analysis_file_results`, `analysis_symbols`, and `analysis_references`. Runs are versioned by successful indexing snapshot, pipeline version, and parser version. Composite foreign keys keep file results, source references, and internal reference targets within that snapshot. Bounded transactions write file outcomes, parser language/script kind, exact source ranges, diagnostics, truncation flags, bindings, export metadata, and graph coverage details; dependency edges are derived from references. Complete coverage publishes as `succeeded`; incomplete but fully accounted-for coverage publishes as `partial` with reason codes. Publication checks reconcile processed file and reference counts against persisted counters. Failed/in-progress runs are excluded from the published-run query, and analysis failures do not change indexing state or the successful repository snapshot.

The existing indexing worker now reconciles successful snapshots into idempotent versioned analysis runs, claims indexing and analysis work fairly under its existing PostgreSQL advisory lock, and analyzes source content read from the pinned successful database snapshot. Bounded batches persist each file as parsed, partial, unsupported, skipped, or failed with explicit coverage accounting. Interrupted and transient infrastructure failures are recovered under the lock with at most three attempts; deterministic file-level exclusions are recorded instead of retried. Previous published analysis versions and repository snapshots remain available. This runs in the existing persistent Node.js process and does not make GitHub requests during analysis. No new service, dependency, migration, analysis API, or UI was added for M6.4.

M6.4 uses provisional whole-run limits of 250 JavaScript/TypeScript files, 10 MiB aggregate selected source, a 60-second deadline, 256 KiB per file, 5 million AST nodes, 20,000 symbols, 10,000 references, and an 8 MiB serialized-result budget. Each analysis persistence batch is capped at 10 files and also obeys the stricter database row/byte bounds. Source and manifest caps are explicit: all snapshot source paths are accounted for in coverage with skip reasons; files are not silently omitted. These limits require production/load measurement and are not latency guarantees.

The user reports migration 0002 applied to the dedicated PostgreSQL 19 `repocompass_test` database and later to the development database `repocompass` on 2026-12-10; all seven tables were verified in the development database. The corrected M6.4 integration suite passed 20/20 in the user's run; the user also reports a successful production-server analysis smoke against `expressjs/morgan`. Codex did not connect to PostgreSQL or perform that smoke test. See the Evidence Pack for exact attribution, the earlier 19/20 failure and correction, and smoke-test details. Package-aware root-directory `require("..")` resolution remains unsupported and is reported as incomplete coverage.

## Static analysis read APIs (M6.5)

All analysis results are pinned to the explicitly supplied `snapshotId` and `analysisRunId`. Each result query verifies that the snapshot belongs to the requested repository, the indexing job succeeded, and the selected analysis run is published (`succeeded` or `partial`). Status discovery is the only endpoint that includes queued, running, or failed run metadata; it never returns their result rows. A failed/new current-version attempt does not replace the recommended previously published run. Responses are allowlisted JSON with `Cache-Control: no-store`; failures use the existing generic `400 invalid_request`, `404 not_found`, and `503 service_unavailable` contracts.

- `GET /api/repositories/{repositoryId}/analysis?snapshotId={jobId}` reports the successful snapshot, current pipeline state (`not_started` when absent), up to 100 deterministic analysis-run summaries, `runCount`/`runsTruncated`, and the recommended published run ID. Current-version runs are prioritized in the bounded list and recommendation; otherwise the latest published version is recommended. Coverage details are limited to 256 KiB and failure messages are fixed safe text.
- `GET /api/repositories/{repositoryId}/symbols?snapshotId={jobId}&analysisRunId={runId}[&fileId={fileId}&limit=20&cursor=...]` returns symbol identity, kind, parent/export metadata, file path, and validated UTF-16 source ranges. Keyset ordering is path (`C` collation), start offset, file UUID, and ordinal. Page size defaults to 20 and is capped at 50; cursors are versioned and bound to repository, snapshot, run, and file filter.
- `GET /api/repositories/{repositoryId}/files/{fileId}/dependencies?snapshotId={jobId}&analysisRunId={runId}&direction=incoming|outgoing[&limit=20&cursor=...]` returns persisted reference kind/specifier, resolution status/reason, external classification, bindings/type-only metadata, source ranges, and snapshot-scoped source/target paths. It uses deterministic keyset pages (20 default, 50 maximum). External/unresolved references have no fabricated target.
- `GET /api/repositories/{repositoryId}/dependency-graph?snapshotId={jobId}&analysisRunId={runId}[&nodeLimit=200&edgeLimit=500]` derives deduplicated directed edges from persisted internal references. Defaults are 200 nodes/500 edges; hard maxima are 500/2,000. Source analysis is bounded by existing caps (1,000 files, 10,000 references); over-cap stored results fail closed. Type-only counts use the statement flag or the persisted binding flags (all bindings type-only), matching analyzer semantics. Every returned edge references returned nodes. Cycle components are computed over the bounded persisted graph, not merely the response slice, and include coverage/truncation semantics; incomplete analysis cannot claim that no other cycles exist.

These APIs read PostgreSQL only, use parameterized SQL and existing indexes, and do not fetch GitHub, read the filesystem, retrieve source content, or execute repository code. Migration 0002 already supplies indexes for run-scoped symbols and incoming/outgoing references; no migration or dependency was required. The user reports 21 PostgreSQL integration tests passing across two files on the dedicated `repocompass_test` database and basic live HTTP smoke checks succeeding for all four APIs using `expressjs/morgan`. Codex separately ran 445 default tests, lint, typecheck, production build, and diff check; it did not connect to PostgreSQL or perform live API requests. See the Evidence Pack for the precise coverage and limits of those user-performed checks.

Example status request and abbreviated response:

```http
GET /api/repositories/123e4567-e89b-12d3-a456-426614174000/analysis?snapshotId=123e4567-e89b-12d3-a456-426614174001
```

```json
{"analysis":{"repositoryId":"123e4567-e89b-12d3-a456-426614174000","snapshot":{"id":"123e4567-e89b-12d3-a456-426614174001","commitSha":"…","finishedAt":"…"},"state":"succeeded","recommendedPublishedRunId":"123e4567-e89b-12d3-a456-426614174002","runs":[{"id":"123e4567-e89b-12d3-a456-426614174002","status":"succeeded","coverage":{"complete":true,"reasons":[]}}],"runCount":1,"runsTruncated":false}}
```

For symbols/dependencies/graphs, first choose an `analysisRunId` from this response and pass it with the same `snapshotId`. A symbols page resembles `{"repositoryId":"…","snapshotId":"…","analysisRunId":"…","items":[{"id":"…","file":{"id":"…","path":"src/index.ts"},"name":"start","kind":"function","parent":null,"export":{"default":false},"range":{"start":{"offset":0,"line":1,"column":1},"end":{"offset":24,"line":1,"column":25}}}],"nextCursor":null}`. Graph results include `nodes`, deduplicated `edges`, `cycles` with `basis`/coverage fields, and `truncation` returned/omitted counts.

## Static analysis explorer (M6.6)

The snapshot explorer includes a static-analysis workspace. It polls analysis status for the selected successful snapshot, separates active analysis from the recommended published run, and displays coverage, skipped files, symbols, and dependency references. Symbol selection highlights the parser's UTF-16 source range. Incoming/outgoing references identify resolution and type-only status; internal files can be opened in the same pinned snapshot. A dedicated Dependency Explorer provides a React Flow canvas with deterministic Dagre layout, compact file cards with actual directory context, full and focused views, path/test filters, minimap, pan/zoom/fit/reset, expanded mode, cycle and edge-type cues, selected-file details, and accessible file/dependency lists. Filtering is local and does not alter analysis coverage or server truncation. Graph edges are recorded references, not runtime execution order. Partial coverage is shown explicitly; absence of displayed cycles is not evidence that a repository is cycle-free.

All analysis reads explicitly use the explorer's `snapshotId` and selected `analysisRunId`; changing the successful snapshot resets analysis view state. Repository strings and source text remain rendered as text. The graph libraries are dynamically loaded only when Dependency Explorer is opened. Codex validation passed 475 tests across 47 files and 8 focused graph tests; a follow-up addressing three Codex review findings passed 480 tests across 48 files and 13 focused tests, plus lint, typecheck, production build, and diff check. The user reports the earlier PostgreSQL suite passed 21/21 before the final graph redesign, and reports 9/9 redesign browser checks passed before the follow-up UI-state fixes. M6.6 was subsequently merged as commit `3cc8c8101fb0c09a4c65fbc871edcf6fa522642e`; hosted CI run `49003787607` passed both jobs. PostgreSQL integration was not rerun, and targeted browser retesting of the follow-up fixes remains pending. M6.7 review ran 104 focused analysis/workbench tests with no application changes. Bundle measurements and attribution are in `docs/EVIDENCE_PACK.md`.

Java/Spring Boot analysis, additional language support, function-level call graphs, interactive control-flow graphs, and framework-aware application tracing are proposed future capabilities outside the implemented MVP. Current priorities are analysis hardening, repository search, evidence-grounded AI, Codex capabilities, deployment, and submission readiness.

## Continuous integration

GitHub Actions runs on pushes to `main`, pull requests targeting `main`, and manual `workflow_dispatch` runs. The workflow uses Node.js 22.12.0 from `.nvmrc`, `npm ci`, and two isolated Ubuntu jobs:

- Quality: `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build`.
- PostgreSQL integration: a disposable PostgreSQL 17 service, a database-local restricted test role, numbered migrations applied in filename order, and `npm run test:integration` against only `repocompass_test`. Integration files remain serialized; concurrency within each test is retained.

Actions are pinned to reviewed full commit SHAs. The workflow has read-only repository permissions, job timeouts, and cancellation for superseded runs. It does not deploy, use repository secrets, connect to development/production databases, or execute indexed repository code. CI uses PostgreSQL 17 to exercise the supported SQL features; the user's PostgreSQL 19 setup is separate. Hosted Linux CI does not replace the outstanding Linux production-runtime compatibility review.

To reproduce the quality job locally, use Node.js 22.12.0 and run the commands below. To reproduce the integration job, follow the dedicated-database safeguards and migration setup in [`db/migrations/README.md`](db/migrations/README.md); never point it at a development database. For failures, open the repository's **Actions** tab, select the workflow run, and inspect the failed job and step logs. CI does not currently publish artifacts or perform deployment.

## Checks

```powershell
npm run lint
npm test
npm run typecheck
npm run build
```

The optional PostgreSQL integration suite is separate from `npm test` and requires a dedicated, migrated `repocompass_test` database plus `REPOCOMPASS_TEST_DATABASE_URL`. Follow the isolation and setup instructions in [`db/migrations/README.md`](db/migrations/README.md) before running `npm run test:integration`. Do not point it at the development database. The user initially reported all 8 lifecycle tests passing in 1.12 seconds. After Milestone 5.1, the user reported all 11 tests then present passing in 1.34 seconds after fixing a test pagination isolation issue. After Milestone 5.2, the user confirmed all integration tests passed but did not provide the exact count or duration. The dedicated database retains the earlier `octocat/Hello-World` smoke-test repository. Codex does not run the live suite as part of `npm test`.

The user also reported a local production-server smoke run against `repocompass_test` at `127.0.0.1:3001`: application and database health checks passed, and all five repository submission/read API operations succeeded for public repository `octocat/Hello-World`. The job progressed from queued to succeeded with 1/1 files processed and 100% progress. See the Evidence Pack for reported identifiers and run details. This was local validation, not a public deployment. This smoke test predates the M9.4 access and admission requirements.

The user also reports successful HTTP smoke tests for the file-tree and file-content endpoints against the retained `octocat/Hello-World` repository. The content endpoint returned the expected repository and successful snapshot metadata, commit SHA, README documentation metadata with a 13-byte size, and exact content `Hello World!\n`. Neither endpoint returned a content hash. These are user-performed checks; Codex did not connect to PostgreSQL or run the live integration suite.

For M9.3 owner acceptance results, remaining accessibility checks and live evaluation details, see [M9.3 owner-assisted acceptance](docs/M9_3_ACCEPTANCE.md).

## Persistent Node.js runtime

For a local production-mode check, build and start the Next.js server with:

```powershell
npm run build
npm start
```

Deploy this app on a persistent Node.js runtime. The in-process indexing worker must not run in a serverless environment that may terminate the process between requests. It acquires a PostgreSQL advisory lock, recovers interrupted jobs, and then processes queued jobs. Follow the [deployment runbook](docs/DEPLOYMENT.md) for gateway security, database TLS, health probes and recovery. Owner acceptance on December 18 verified PostgreSQL 19.0 migration 0003 on both local databases, 33 integration tests, all three health endpoints, four HTTP checks, eight browser checks and idle-worker restart. Together with 807 default tests, M9.4 records 840 passing tests across 75 files. [PR #9](https://github.com/devishree2305/RepoCompass/pull/9) merged M9 into `main` on December 18 as `21c1d94`; the owner independently verified both [required PR CI jobs](https://github.com/devishree2305/RepoCompass/actions/runs/50313145518) and the completed Codex code review. Post-merge CI was not visible at the owner's check. Hosted functional smoke passed December 20; full operational acceptance remains pending. See the [M10 hosting and acceptance plan](docs/M10_DEPLOYMENT_PLAN.md). M10.2 prepares a strictly free Render demonstration with a native Node gateway and private Next listener. Follow the [owner setup instructions](docs/M10_RENDER_SETUP.md). M10.3 owner-assisted Free Render database provisioning, verified TLS, migrations, least-privilege checks and initial empty-schema backup/restore are accepted. Hosted Linux TLS and role identity, detailed gateway and worker recovery checks, and populated recovery acceptance remain pending. [Database evidence](docs/EVIDENCE_PACK.md#m103-owner-provisioning-and-recovery).

M10.4 corrects two confirmed defects: native owner forms previously sent a null Origin under `no-referrer`, and startup attempted the worker advisory lock only once during deployment overlap. The gateway now preserves the exact HTTPS Origin for its form, and startup retries verified contention within the existing readiness window. The original hosted worker failure's cause remains unconfirmed. Local gateway checks, 161 targeted application regressions, lint, typecheck, production build and isolated startup smoke passed. The owner reported login and startup working after delivery. Detailed hosted security and recovery checks remain pending. The reviewed hosted application revision is `ebbdb21662450e643983fbaa264024f2153cd667`. Documentation delivery at `8382b992d8339260f66af624ccb2e23a98b0ec45` was a separate Git checkpoint. [PR #10](https://github.com/devishree2305/RepoCompass/pull/10) merged as `fdf1bf88c1b3358000a600337609c43e68d5771d` after successful quality and PostgreSQL CI. [Post-merge CI](https://github.com/devishree2305/RepoCompass/actions/runs/50654895047) also passed. The reviewed hosted revision remains `ebbdb21662450e643983fbaa264024f2153cd667`. Use `node scripts/render-start.mjs` for the Render production service and follow the [owner acceptance checklist](docs/M10_RENDER_SETUP.md#owner-deployment-checklist). See [M10.4 evidence](docs/EVIDENCE_PACK.md#m104-hosted-gateway-and-worker-incident).

- Set server-only `REPOCOMPASS_PUBLIC_ORIGIN` and `REPOCOMPASS_OWNER_TOKEN` to enable production POSTs. The browser holds no owner key. Use a protected owner client or an authenticated gateway that supplies the bearer only for approved requests. Missing or invalid configuration disables writes. No end-user accounts are required.
- Production reserves up to two submissions per rolling minute and twelve per day before GitHub. At most two jobs may be queued or running globally and one per repository. Twelve retained attempts, including failures, stop further indexing until owner review. Monitor real storage and GitHub usage. Use only public-read credentials or omit the GitHub token.

### Explain workspace

Explain accepts a repository question and offers source citations tied to the selected indexed snapshot. It reports evidence coverage and may abstain when evidence is insufficient. Citation clicks open the verified source location. Generated explanations can be inaccurate.

For a restricted single-instance Groq pilot, confirm that the account remains on the free plan and review its privacy settings. In your ignored `.env.local`, set:

```dotenv
REPOCOMPASS_EXPLANATIONS_PROVIDER=groq
REPOCOMPASS_GROQ_FREE_TIER=1
GROQ_API_KEY=<your-server-only-key>
```

Remove `REPOCOMPASS_EXPLANATIONS_FAKE` if present and restart the development process. Open an indexed public repository that you are authorized to process. In Explain, review and explicitly accept transmission of your question and selected source excerpts before asking. Omit credentials and confidential text. The owner confirmed the free plan and Inference APIs Zero Data Retention on December 18. Reconfirm these settings before enabling live inference. RepoCompass does not inspect that setting. See [Groq data controls](https://console.groq.com/docs/your-data).

For a local fixture demo set only `REPOCOMPASS_EXPLANATIONS_FAKE=1` and restart in development mode. Fixture responses are labeled. Live and fixture opt-ins conflict and disable the provider. The default is disabled.

All live dispatches require migration 0003, including in development. Shared PostgreSQL reservations survive restarts and charge failed calls. The free-tier pilot caps requests at 5/minute and 50/24 hours, with conservative combined budgets of 7,600 and 190,000 units respectively. Verify provider retention and free-plan limits before enabling. External organization usage is outside this ledger. See [architecture](docs/ARCHITECTURE.md#m83-explain-and-groq-pilot) for limits.
