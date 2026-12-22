# RepoCompass Project Instructions

## Project objective

RepoCompass helps developers understand undocumented and unfamiliar software repositories. The first release is a one-month MVP for public GitHub repositories, starting with JavaScript and TypeScript.

## V1 baseline and V2 development

The owner submitted the stable V1 MVP at `22719fa98859339b723a3a86eeb5f5b5995b736e`. Preserve V1 implementation, evidence and production deployment. V2 development targets the owner-created `release/v2` branch through scoped feature branches and reviewed pull requests with passing CI. Never commit directly to `main` or `release/v2`. A further challenge submission is targeted for December 29, 2026, subject to verified acceptance.

## Approved V1 MVP scope

Prioritize:

- Public GitHub repository ingestion.
- Repository file and directory exploration.
- Language and likely entry-point detection.
- JavaScript and TypeScript import and dependency mapping.
- Search and visible indexing progress.
- File and module explanations grounded in indexed repository evidence.

V1 excluded execution-flow tracing, architecture diagram generation, characterization-test assistance and bug investigation. The owner explicitly approved the following bounded V2 scope.

## Approved V2 scope

- Language-neutral function-level static control-flow graphs and an interactive Logic Explorer for indexed JavaScript/TypeScript.
- Evidence-based, bounded cross-file call candidates with explicit unresolved and ambiguous paths.
- Conditional Java syntax parsing and Spring Boot controller-to-service-to-repository tracing for supported static patterns.

Maintain immutable successful snapshot and versioned analysis boundaries. Preserve V1 Search, Explain, indexing and graph contracts. Analyze source as untrusted text and never execute repository code, dependencies or build commands. Report unsupported syntax, resource limits and uncertain dispatch explicitly. Runtime execution tracing, full semantic/type analysis, arbitrary framework and DI resolution, test generation and bug investigation remain deferred. Scope, sequencing and acceptance gates are in [M11 V2 foundation plan](docs/M11_V2_FOUNDATION_PLAN.md). Production migration, deployment and provider changes require separate owner authorization.

## Approved technology and architecture decisions

- Use Next.js, React, TypeScript, Node.js, and PostgreSQL.
- Keep the initial application simple: one application and one PostgreSQL database.
- Run indexing in-process initially. Deploy the application on a persistent Node.js runtime that remains alive while indexing tasks execute; do not deploy this design to a serverless runtime that may terminate background work.
- Keep the analyzer language-neutral and extensible. Implement JavaScript and TypeScript first.
- Put AI explanations behind a separate, replaceable provider interface. Do not select or couple the application to a specific AI provider until that decision is made explicitly.
- Defer Redis, BullMQ, pgvector, and other services or technologies until a documented need justifies them.

## Engineering guidance

- Separate repository fetching, analysis, persistence, provider integration, and presentation through clear module boundaries, without creating services solely for separation.
- Apply documented file-count, file-size, and repository-size limits during ingestion.
- Treat repository contents as untrusted data. Do not execute indexed repository code.
- Keep explanations traceable to source evidence and make evidence references available to the UI.
- Follow established project conventions and make focused changes.
- Add or update tests when implementation behavior changes; document how to run relevant checks.

## Database integration

- Read the database connection string only from `DATABASE_URL` and use the shared pool in `src/lib/db/pool.ts`; do not create a pool per request.
- Keep `.env.local` and all real credentials out of Git. Never log a connection string or raw database error, and never return either to a client.
- Use parameterized values for SQL queries.
- Keep schema changes in numbered SQL migrations under `db/migrations/`. Do not add an ORM or migration framework without an approved need.
- Do not make ad hoc schema changes outside a reviewed migration.

## Challenge documentation

- Keep `docs/ARCHITECTURE.md` current when technical decisions change.
- Keep `docs/IMPLEMENTATION_PLAN.md` current as milestones are completed or re-scoped.
- Update `docs/EVIDENCE_PACK.md` throughout the challenge under its exact eight stages: Understand, Plan, Build, Test, Review, Document, Ship, and Automate. Record prompts and capabilities used, decisions, implementation evidence, tests, reviews, deployment, and automation as they occur. Do not reconstruct the evidence pack only at the end.
- Never put secrets, credentials, or access tokens in the evidence pack.

## Completion notes

When reporting a change, summarize what changed, relevant decisions, tests or checks performed and their outcomes, and any known unfinished work or risks.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
