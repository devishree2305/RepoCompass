# M14 baseline receipt

On December 28, 2026, [PR #15](https://github.com/devishree2305/RepoCompass/pull/15) merged into `release/v2` at `8e8def9a431d47c9cb74d853557e66df855dd3d9`. GitHub reports the PR merged at 15:34:15 UTC. The merge parents are `7c797e8a4ca13d10c9d45b56fa0ffda81af8cbff` and the accepted M13.5 candidate `7ba0a6edd0a4c24af9f26b2757826d47bccd4867`. Both the merge and candidate have tree `35993dc0049dc52a8b21dc70da1746f12c9bce94`.

[Post-merge CI #54](https://github.com/devishree2305/RepoCompass/actions/runs/52327201140) passed [Quality](https://github.com/devishree2305/RepoCompass/actions/runs/52327201140/job/161836676657) and [PostgreSQL](https://github.com/devishree2305/RepoCompass/actions/runs/52327201140/job/161836675882). Quality passed 1,108 unit tests, lint, typecheck, locked install, build and Java production smoke. PostgreSQL 17.12 passed 52 integration tests and the separate populated-upgrade test, including restricted runtime and worker/API checks. CI used Node 22.12.0/npm 10.9.0.

Remote main and the peeled `v1.0.0-challenge` tag remained `22719fa98859339b723a3a86eeb5f5b5995b736e`. Created `feat/m14-logic-explorer` from the verified release head without an upstream. The four outstanding M13 receipt files and `next-env.d.ts` were preserved. No implementation, database or deployment operations occurred.

Workspace-matching local `turn_context` at `2026-12-28T15:34:23.956Z` records `gpt-6-luna` with high reasoning effort. This verification used Git and GitHub CI inspection. No token or cost attribution was measured.

The owner clarified that Low was the intended effort for M13 post-merge verification. High was selected unintentionally. The actual Luna/High metadata above is retained.
