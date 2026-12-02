# RepoCompass Implementation Plan

## Goal and constraint

Deliver the Repository Understanding MVP within a one-month challenge. Favor a small, coherent implementation over additional services or deferred features. Update this plan as milestones complete or priorities change.

## Milestones

### 1. Foundation and project decisions

- Set up the Next.js, React, and TypeScript application and shared conventions.
- Establish PostgreSQL configuration, schema migration workflow, and initial data model.
- Record repository ingestion and persistence limits.
- Confirm local development instructions and persistent Node.js deployment assumptions.

### 2. Public repository ingestion

- Accept and validate public GitHub repository URLs.
- Retrieve repository metadata and supported source files.
- Bound the number and size of files and total ingestion work.
- Persist an indexing job and report its state and progress.
- Handle invalid repositories, GitHub errors, and interrupted work clearly.

### 3. JavaScript and TypeScript analysis

- Define a language-neutral analyzer contract and shared analysis pipeline.
- Detect file languages and likely entry points.
- Extract JavaScript and TypeScript symbols and imports.
- Persist import/dependency edges with file and source-location evidence.
- Keep extension points clear for future analyzers without implementing other languages now.

### 4. Repository exploration and dependency mapping

- Present the repository directory and file tree.
- Show language composition and likely entry points.
- Let users inspect files and navigate import/dependency relationships.
- Provide useful empty, loading, and indexing states.

### 5. Search and evidence-grounded explanations

- Search file paths and extracted symbols using PostgreSQL.
- Define a provider-neutral explanation interface and a replaceable adapter boundary.
- Supply relevant indexed evidence to the explanation use case and expose evidence references in results.
- Avoid choosing or binding to a specific AI provider as part of the initial architecture.

### 6. Test, review, and release readiness

- Test ingestion validation and limits, indexing state transitions, analyzers, dependency extraction, search, and evidence references.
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

## Local run instructions (to complete during foundation)

The application has not been implemented yet, so package scripts and migration commands do not exist. Once they are added, document the exact setup here. The intended workflow is:

1. Install the declared Node.js version and package manager.
2. Start PostgreSQL locally and create the development database.
3. Copy the documented environment template and set the database URL.
4. Install dependencies and apply migrations.
5. Start the Next.js development server using the repository's development script.

The final instructions must use actual scripts and configuration from the repository and must not require Redis, BullMQ, pgvector, or a selected AI-provider key for baseline development.
