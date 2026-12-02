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
| — | Not started. | — | — | — |

### Build notes

- Record changed components, data migrations, analyzer support, and meaningful tradeoffs as they happen.
- Record deviations from the MVP and link to approval or rationale.

## Stage 4 — Test

### Objective

Show that ingestion, analysis, exploration, search, progress reporting, and evidence references work for the supported scope.

### Evidence log

| Date | Prompt / task | Codex capabilities used | Checks and results | Follow-up / links |
|---|---|---|---|---|
| — | Not started. | — | — | — |

### Coverage notes

Record representative repositories and languages, expected versus observed results, failures, and known gaps. Do not claim a check passed unless it was run and its result was observed.

## Stage 5 — Review

### Objective

Review implementation quality, security boundaries, reliability, usability, and alignment with the one-month MVP.

### Evidence log

| Date | Review scope / prompt | Codex capabilities or reviewers | Findings by priority | Resolutions / links |
|---|---|---|---|---|
| — | Not started. | — | — | — |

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

### Documentation checklist

- [x] Project-specific Codex instructions.
- [x] Initial architecture and technical decisions.
- [x] One-month implementation milestones.
- [x] Living evidence structure for all eight challenge stages.
- [ ] Exact local commands after package scripts and migrations exist.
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
