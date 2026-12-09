# RepoCompass Model Usage Record

## Methodology

Model records reflect Codex configuration settings verified by the user. Session-level overrides are not independently tracked, so configuration records describe the selected/default setting for the documented project period rather than claiming session telemetry. No token counts, session identifiers, or unobserved selections are inferred.

## Configuration history

| Project period | Model and reasoning effort | Verification and context |
|---|---|---|
| Through Milestone 5.6 | GPT-5.4 / Medium | User-verified observed configuration default, checked through PowerShell on December 8, 2026. |
| Starting with Milestone 6.0, including M6.1 | GPT-5.4 / High | User-verified explicit selection for complex architecture and parser feasibility planning/implementation. The configuration transition is recorded by milestone; no separate change date is asserted. |
| M6.2 implementation | GPT-5.4 / High | User-verified selected configuration for the symbol extraction and dependency-resolution implementation task. |

## Usage log

| Date / milestone | Lifecycle stage | Model and reasoning effort; source | Task complexity and selection justification | Codex capabilities used | Outcome and validation | Evidence |
|---|---|---|---|---|---|---|
| 2026-12-08 / Milestone 5.6 | Build, Test, Review, Document, Ship | GPT-5.4 / Medium; user-verified observed configuration default for this project period. | Moderate: targeted UI/accessibility refinements, regression coverage, documentation, and delivery; the observed default was used. | Repository and Next.js documentation review, React/CSS implementation, Vitest/ESLint/TypeScript/build checks, diff review, documentation, and Git workflow. | Codex reported 338 default tests across 30 files and passing lint, typecheck, production build, and diff check. User separately reported 13/13 PostgreSQL integration tests plus stated browser checks; see Evidence Pack for scope and attribution. | Evidence Pack Stages 4 and 7; shipped commit recorded there. |
| Milestone 6.0 | Understand, Plan | GPT-5.4 / High; user-verified explicit selection for complex architectural planning. | High: design analysis lifecycle, snapshot-bound persistence/API contracts, and staged risks before implementation. | Repository inspection, architecture synthesis, code/schema boundary review, and planning. | Read-only M6.0 proposal provided; no files or application implementation changed in that planning task. | M6.0 user prompt; subsequent M6.1 request contains approved refinements. |
| 2026-12-09 / Milestone 6.1 | Build, Test, Review, Document | GPT-5.4 / High; user-verified explicit selection for parser feasibility work. | High: parser semantics, worker isolation, deployment packaging, bounded benchmarking, tests, and technical documentation. | Installed Next.js docs review, TypeScript Compiler API prototype, Node worker_threads implementation, synthetic benchmark authoring/execution, unit/static/build validation, documentation updates. | Codex: 359 default tests across 32 files, lint, typecheck, production build, and diff check passed. Synthetic benchmark measurements and production-packaging limitations are recorded in Evidence Pack. No PostgreSQL or external services were used. | M6.1 user prompt, `scripts/benchmark-parser.cjs`, parser tests, and Evidence Pack Stages 3–6. |
| 2026-12-09 / M6.1 final review and delivery | Review, Test, Document, Ship | GPT-5.4 / Medium; user-provided intended configuration for this task. | Moderate: focused worker-protocol/security review, production trace verification, regression validation, and delivery. | Parser/worker code review, Next.js trace inspection, targeted runtime checks, Vitest/ESLint/TypeScript/build validation, documentation updates, and Git delivery workflow. | Codex: 362 default tests across 32 files; lint, typecheck, production build, and diff check passed. Trace-resolved worker startup succeeded in the current Windows source layout. Clean production-only installation, Next production-server parser invocation, and Linux remain unverified. | M6.1 final review and delivery prompt; M6.1 Evidence Pack Stages 4–6; final Git delivery result. |
| 2026-12-09 / M6.2 | Build, Test, Review, Document, Ship | GPT-5.4 / High; user-verified selected configuration. | High: bounded AST extraction, path-safe resolution, deterministic graph construction, explicit coverage semantics, and preservation of prior worker safety limits. | TypeScript Compiler API, Node worker_threads protocol hardening, resolver/graph implementation, synthetic fixtures, Vitest/ESLint/TypeScript/build checks, code review, documentation and Git delivery workflow. | Codex: 394 tests across 35 files passed; lint, typecheck, production build, and diff check passed. Implementation commit `c5c4db995aa9899bc5069cfd2315c204eeea71d1` was pushed and remote hashes matched. No database, migrations, external requests, or production integration were performed. | M6.2 user request; implementation commit; `src/lib/analysis/`; Evidence Pack Stages 3–7. |

## Reusable record template

| Date / milestone | Lifecycle stage | Model and reasoning effort; source | Task complexity and selection justification | Codex capabilities used | Outcome and validation | Evidence |
|---|---|---|---|---|---|---|
|  |  |  |  |  |  |  |
