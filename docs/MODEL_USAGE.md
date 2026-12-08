# RepoCompass Model Usage Record

This file records model usage only when session-level evidence is available. A configured default is not proof that a session used that model. Do not infer model choice, reasoning effort, token use, or session identifiers from task quality or repository content.

## Verified configuration defaults

The user reports verifying the following Codex configuration through PowerShell on December 8, 2026:

```toml
model = "gpt-5.4"
model_reasoning_effort = "medium"
```

These are configuration defaults only. They do not establish the model or reasoning effort selected for any historical or current Codex session. Verification source: user-reported PowerShell inspection; no configuration file or session telemetry is included here.

## Usage log

| Date / milestone | Lifecycle stage | Actual model and reasoning effort; verification source | Task complexity and selection justification | Codex capabilities used | Outcome and validation | Evidence / commit |
|---|---|---|---|---|---|---|
| 2026-12-08 / Milestone 5.6 | Build, Test, Review, Document, Ship | Actual session model and effort: **unverified**; session-level metadata was unavailable. The verified `gpt-5.4` / `medium` defaults above are not attributed to this session. | Complexity assessed as moderate: focused UI/accessibility refinement, regression tests, cross-cutting documentation, final review, and Git delivery. Model-selection justification: **unverified**; no evidence records a session-level selection. | Repository/file inspection, installed Next.js documentation review, React/CSS edits, Vitest/ESLint/TypeScript/Next build execution, diff review, documentation authoring, and Git workflow. | Codex default validation: 338 tests across 30 files, lint, typecheck, production build, and diff check passed. User reports 13/13 dedicated PostgreSQL integration tests passed and specified desktop/mobile browser checks; see Evidence Pack for attribution and limits. | Evidence Pack Stages 4 and 7; final delivery is identified by the commit message recorded in Stage 7. |

## Reusable record template

Copy this row for future work and preserve unknown values as “unverified”:

| YYYY-MM-DD / milestone | Lifecycle stage | Actual model and reasoning effort; verification source | Task complexity and selection justification | Codex capabilities used | Outcome and validation | Evidence / commit |
|---|---|---|---|---|---|---|
|  |  |  |  |  |  |  |

Historical model selections, reasoning effort, token consumption, and session identifiers are unverified unless a contemporaneous session record is added with its source. Never reconstruct them from the configuration defaults.
