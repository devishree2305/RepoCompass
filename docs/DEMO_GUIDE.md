# RepoCompass — demonstration guide

[Open the live demonstration](https://repocompass-uj6b.onrender.com/) · [Hosted acceptance](M10_HOSTED_ACCEPTANCE.md) · [Architecture](ARCHITECTURE.md)

## What problem does RepoCompass solve?

Unfamiliar repositories make onboarding and maintenance slow. RepoCompass builds a bounded, inspectable snapshot of a public repository and combines source navigation, import relationships, search and evidence-grounded explanations. It connects explanations and dependency insights to a versioned source snapshot, enabling developers to investigate answers and assess coverage.

## Evaluate the existing hosted snapshot

1. Open the live application. Allow a cold start if Render Free was idle.
2. Open **Repositories** and select `devishree2305/shopledger`. The December 20 acceptance observed a successful 22/22-file indexing attempt at 100%.
3. Choose **Explore Codebase**. Expand directories, choose `server.js`, inspect source lines and symbols, and select another file without changing the underlying successful snapshot.
4. Open **Dependency Explorer** and inspect internal dependencies, nodes and edges. Select a node to inspect its related source. The observed graph had 19 files and 38 connections, including eight outgoing internal dependencies for `server.js`.
5. Open Search and try these actual observed examples.

| Mode | Query | December 20 result |
| --- | --- | --- |
| Path | `server.js` | 1 result |
| Symbol | `invoice` | 2 results |
| Source | `invoice` | 5 results |

6. Open Explain, inspect the selected-file focus, suggested/question input and explicit consent. The owner can lead a live explanation demonstration on an approved narrow question. When an answer is returned, inspect its citation links and navigate to the corresponding indexed source ranges. The evidence-limited system can abstain when the indexed context is insufficient.

The published ShopLedger analysis was partial (19/19 considered, 16 analyzed, 3 skipped). JavaScript and TypeScript are the initial static-analysis languages. Other eligible text can be explored and searched. Dynamic imports, unsupported syntax and incomplete coverage may limit analysis. A partial run does not invalidate a successful snapshot.

## Owner-led workflow or reproducible local setup

Hosted public visitors can list repositories, explore published snapshots, inspect dependencies and search. Repository submissions and live explanation generations require owner authentication. These restrictions protect GitHub API quotas, provider quotas, database capacity and production integrity. The owner can demonstrate an approved submission, wait for indexing and analysis, and show a consented explanation. The owner reported a narrow hosted Explain test succeeded after a broad request abstained; the exact answer and citations were not supplied.

To reproduce locally, follow the [README setup](../README.md#run-locally) and [migration instructions](../db/migrations/README.md) using your own isolated PostgreSQL database and Node.js 22.12+. Use the lockfile, apply migrations 0001–0003 and run the loopback development server. Local mutation opt-in is for loopback development only. Live provider use is optional and requires your own authorized credentials and consent. Follow the [deployment security runbook](DEPLOYMENT.md) for any hosted configuration.

## Evidence and limits

- [Hosted acceptance](M10_HOSTED_ACCEPTANCE.md) identifies observed results, owner reports and pending checks.
- [Evidence Pack](EVIDENCE_PACK.md) documents all eight lifecycle stages, tests, reviews and decisions.
- [Model Usage](MODEL_USAGE.md) documents development model metadata and attribution.
- [Implementation Plan](IMPLEMENTATION_PLAN.md) records remaining acceptance gates.

Render Free can suspend when idle, wake slowly, or restart; its database expires after 30 days. A live network or capacity failure may temporarily interrupt the demo. The initial empty-schema backup was restored successfully. Full populated recovery, hosted resource usage, accessibility, broader AI quality and final release acceptance remain open. The reproducible local workflow and recorded acceptance evidence support evaluation when the hosted service is unavailable.
