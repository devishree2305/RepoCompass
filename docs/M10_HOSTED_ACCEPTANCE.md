# M10.5 — Hosted acceptance

**December 20, 2026 · reviewed revision `ebbdb21662450e643983fbaa264024f2153cd667` · functional smoke accepted**

[Live RepoCompass](https://repocompass-uj6b.onrender.com/) · [Evaluator guide](DEMO_GUIDE.md) · [Evidence Pack](EVIDENCE_PACK.md#m105-hosted-functional-acceptance)

The reviewed release uses Render Free in Singapore, a native Node gateway with a private loopback Next.js listener, a persistent in-process worker and PostgreSQL 17.12. The deployment contract requires verified external TLS, restricted database privileges, exact Host/Origin checks, owner gateway authentication and durable admission. The owner operated the deployment; this task inspected repository documentation and metadata only. The live dashboard and settings were not independently inspected by Codex. The original M10.4 worker startup failure's cause remains unknown even though startup subsequently worked.

## Hosted functionality acceptance

These observations were supplied from an independent ChatGPT-assisted browser verification. They are separate from Codex tests and owner operational reports.

| Area | Observed result | Status |
| --- | --- | --- |
| Application, database and worker health | All three returned healthy JSON | Passed |
| Public repository listing | `devishree2305/shopledger` displayed | Passed |
| Indexing | Succeeded, 22/22 files, 100% | Passed |
| Snapshot provenance | Commit `68c85a9e1cb97c470b4bfd9d1a3f99488cec8639`, snapshot `8ef293ce-bfef-40ff-9fba-4e60315e7b2c` | Passed |
| Published analysis | Abbreviated run ID `a05dc0be`, partial, 19/19 processed, 16 analyzed, 3 skipped, 336 symbols and 47 references | Passed with partial coverage |
| Source exploration | `server.js` and its symbols displayed | Passed |
| Dependency graph | 19 files, 38 connections; `server.js` had 8 outgoing internal dependencies | Passed |
| Path search | `server.js` returned 1 result | Passed |
| Symbol search | `invoice` returned 2 results | Passed |
| Source search | `invoice` returned 5 results | Passed |
| Explain workspace | Question input, selected-file focus and explicit consent controls visible | Passed for controls |

Partial analysis is a published, usable result with explicit coverage gaps. A skipped file does not invalidate the indexed snapshot, and Path/Source search remain independent of successful analysis. Graph/symbol results represent supported static analysis, with no execution-flow guarantee.

## Owner-performed acceptance and inference

The owner reported corrected login and hosted worker startup working. The owner activated Groq, initially requested a broad explanation and observed insufficient evidence. A narrower Explain test subsequently worked, according to the owner. The initial abstention is meaningful evidence of the evidence-limited workflow; the successful answer, citation ranges and provider usage record were not supplied. Exact citation navigation and answer quality remain unverified for this hosted test.

Public reads need no owner credentials. Indexing and live generations require the gateway owner session and server bearer; live Explain additionally requires per-request consent, evidence screening and durable PostgreSQL quota reservation. These are implemented controls, with detailed hosted negative tests and quota accounting still to verify. Product inference uses an opt-in Groq provider separately from Codex development models.

## Outstanding operational, security and release gates

| Gate | Status |
| --- | --- |
| Hosted Linux database CA/hostname and restricted runtime identity | Pending private verification; Windows owner TLS evidence and offline driver tests are separate |
| Detailed negative authorization/CSRF, expiry, logout, private upstream and proxy boundaries | Pending hosted checks; owner login success alone establishes functional access |
| Durable quota accounting and provider plan/retention/usage | Pending hosted verification; consent visible |
| Resource use, cold starts and availability | Pending measured acceptance |
| Controlled interruption, worker recovery, previous successful snapshot preservation | Pending hosted tests |
| Populated backup restore, grant recreation and ledger continuity | Pending; initial empty-schema restore passed separately |
| Detailed keyboard, responsive and screen-reader verification | Pending or limited to previously documented local observations |
| First recurring scheduled automation execution | Pending; manual run is recorded separately |
| Broader AI quality and verified hosted citation navigation | Pending |
| PR review and CI | PR #10 merged; quality and PostgreSQL integration passed on PR and main |
| Final release and competition submission | Pending |

Render Free's documented web allowance is 512 MB RAM, 0.1 CPU and 750 included workspace running hours/month, with idle suspension after 15 minutes, approximately one-minute wake-up and ephemeral web storage. No hosted memory/CPU measurements were supplied; Free PostgreSQL has 1 GB storage, 30-day expiry and no managed backups. Maintain the zero-cost policy and protected off-host backups. See [deployment runbook](DEPLOYMENT.md) and [Render setup](M10_RENDER_SETUP.md) for resource allowances and controlled acceptance. Use the reviewed application revision for demonstration and avoid unapproved mutations or provider calls.

## Assessment

The owner selected the stable M10 release for competition submission. M11 Logic Explorer and M12 Java and Spring Boot support are future enhancements.

The December 20 evidence establishes a working public hosted demonstration of indexing, read-only source exploration, partial static analysis, graph and search. Owner reports establish operational login and a bounded live explanation test. It does not establish complete hosted security, resilience, accessibility, performance or semantic AI quality acceptance. PR #10 subsequently merged at `fdf1bf88c1b3358000a600337609c43e68d5771d`. Both quality and PostgreSQL integration passed in [PR CI](https://github.com/devishree2305/RepoCompass/actions/runs/50654610644) and [post-merge CI](https://github.com/devishree2305/RepoCompass/actions/runs/50654895047). The hosted application revision reviewed here remains `ebbdb21662450e643983fbaa264024f2153cd667`. Full operational acceptance and final submission remain pending.
