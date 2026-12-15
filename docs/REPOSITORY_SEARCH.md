# M7.1 repository search proposal

**Owner-approved M7 architecture.** The PostgreSQL read route implements path, symbol and source modes in the persistent Node.js application. The explorer includes a dedicated Search workspace. Path and symbol search rank names. Source search finds literal text in stored files and returns the first matching location per file. Operational latency targets remain provisional until measured.

## What can be reused

Migration 0001 gives each stored file a unique (indexing_job_id, path). Repository upsert uses the GitHub ID, but reads use the internal repository UUID. Only succeeded indexing jobs expose snapshots. A newer active or failed job leaves the previous successful snapshot visible. The file tree uses C collation for stable comparisons. The content query joins repository, job and file, checks both declared and actual byte size, and distinguishes null content from empty text.

Migration 0002 binds analysis results to run, snapshot and file. The symbol outline orders by path and offsets. The symbol name index covers (run_id, lower(name), file_id). Status discovery prefers the current pipeline/parser version and exposes published succeeded and partial runs. Use its chosen ID or an explicitly selected older published version. Reuse the strict parameter parsing and scoped cursor pattern from src/lib/analysis/read-api*.ts.

Ingestion defaults bound a snapshot to 1,000 selected blobs, 256 KiB per file and 20 MiB total. The lock-owning indexing process independently schedules analysis. Its worker admits at most 250 source files, 10 MiB of source and 20,000 symbols per run. Search reads committed output and needs no worker changes or indexing callbacks. Graph path filtering currently covers only returned graph nodes. Repository-wide search belongs in the snapshot explorer. Its controller already opens files by ID and passes source ranges to the read-only viewer.

## Matching and PostgreSQL choices

| Approach | Useful matches | Cost and decision |
|---|---|---|
| Existing B-trees and bound equality | Exact path in a snapshot and folded symbol name in a run. A compatible prefix predicate may use an index depending on expression and collation. | Start here. Scope first. Basename, folded paths and ranked results may require a scan/sort. Verify plans before promising index use. |
| Literal substring using strpos, or escaped LIKE/ILIKE | Retains punctuation in foo.bar, camelCase, snake_case and directory separators. One-character searches can be broad. | Leading wildcards usually require scanning candidates. Use positional literal comparison in the MVP. If LIKE is used for prefixes, bind values and escape the escape character, percent and underscore. ILIKE follows collation. |
| Full-text search with a simple configuration and GIN | Token and token-prefix queries, especially prose. Dictionaries, punctuation splitting and token positions change identifier semantics. | Later option for word-oriented retrieval. Requires a derived vector, migration/backfill and index maintenance. Lexeme positions do not supply exact viewer offsets. |
| pg_trgm with GIN or GiST | Accelerates selective substrings and can support similarity. Very short or punctuation-heavy patterns yield few useful trigrams. | Requires available extension and installation privileges. Indexing source increases storage, ingestion writes and backfill cost. Measure scoped scans first. Consider an index on names before raw content. |

**MVP semantics.** Path matches compare the basename and full stored relative path. Symbol matches use persisted names across all kinds including functions, classes, methods, interfaces and types. They are declaration hits, not proof of runtime calls. Match exact, then prefix, then substring. For path/symbol discovery default to ASCII case folding with deterministic translation of A–Z on both sides. Preserve original spelling, Unicode and punctuation. No normalization, stemming, word splitting or implicit wildcards. For example, searching Case can find camelCase, while camel case is a different literal. Source mode is case-sensitive, single-line literal text, including identifier fragments, spaces and punctuation. Case folding that changes lengths would make ranges unsafe. Defer Unicode-insensitive matching, regex, fuzzy and token modes.

## Proposed contract and isolation

GET /api/repositories/{repositoryId}/search?snapshotId={jobId}&mode=path|symbol|source&q=... . Symbol mode additionally requires analysisRunId. The explorer first resolves a successful snapshot and uses the existing status API for run discovery. The route accepts only explicit pins, including page one. Optional filters are language (exact stored label) and directory (safe relative POSIX directory prefix at a segment boundary). Reject repeated, unknown and incompatible parameters. Without a published run, Symbol submission is disabled and the workspace explains why. Path and source remain available.

Every result query joins job.id = snapshotId, job.repository_id = repositoryId, job.status = succeeded and file.indexing_job_id = job.id. Symbol queries additionally require run.id = analysisRunId, run.snapshot_id = job.id, run.repository_id = repositoryId and published status, and join symbol/file under that same run and snapshot. Use one bounded read-only transaction on a checked-out shared pool client for scope, hit selection and snippet extraction, with repeatable-read visibility and local statement timeout. Roll back on failure and discard a client if rollback fails. Never redirect to the latest snapshot or run on a stale pin.

200 JSON example (IDs abbreviated for readability):

    {"repositoryId":"R","snapshotId":"S","commitSha":"…","analysisRunId":null,"mode":"source","coverage":{"basis":"stored_text"},"items":[{"fileId":"F","path":"src/app.ts","language":"TypeScript","location":{"startOffset":6,"endOffset":9,"startLine":1,"startColumn":7,"endLine":1,"endColumn":10},"snippet":{"text":"const key = 1;","startOffset":0}}],"nextCursor":null}

Path hits return file identity and metadata without a fabricated source location. Symbol hits add symbol ID, kind, name, persisted exclusive range and run ID. Return run coverage reasons and counts from the published report. Path coverage includes every persisted file row in the successful snapshot. Stored-text coverage includes only its eligible non-null content, across languages. Both exclude files omitted by ingestion. Symbol coverage describes the pinned published analysis run, including skips and truncation reasons. Report these domains even when filters match nothing. Show a scoped empty state on 200 with zero items. Partial symbol coverage must remain visible even on empty pages. Return generic 400 for invalid parameters or cursors, 404 for inaccessible pins, 429 for capacity and 503 for timeouts/unavailability. Use no-store. Discard stale responses on query, mode, filter, repository and snapshot changes, and on run changes for Symbol. Keep current search state across explorer workspace transitions.

## Ranking, pagination and evidence

Assign the first matching path tier in this order: exact filename, exact full path, filename prefix, full-path prefix, literal substring. For symbols use exact name, prefix, then substring. Within each tier order by original file path under PostgreSQL COLLATE "C", then by start offset for symbols, then by immutable result UUID. Source results order by original path under the same collation and file UUID. This groups declarations in reading order and gives predictable repository navigation. C collation gives a deterministic byte order even where locale-aware display would differ. Scope filters come first. Ranking and sorting may still scan scoped candidates and the ASCII-fold expression may only benefit from the run prefix of the existing symbol index.

Use ascending keyset pagination with limit + 1. Define each mode’s sort tuple once and use exactly the same expressions, collation, types and direction for ORDER BY and the strict greater-than continuation predicate. Carry a version, last emitted file/symbol UUID and SHA-256 fingerprint of mode, exact query, filters, page size and pins in a strictly validated base64url cursor (1 KiB encoded maximum). Resolve the anchor by primary key inside the same authorized, filtered snapshot/run and recompute its full sort tuple. Reject a missing or nonmatching anchor. This extra lookup avoids putting a 1,024-UTF-16-unit Unicode path in the cursor or sorting solely by UUID. Enforce an 8 KiB encoded request-target budget before decoding, including percent-encoded query and directory. Offer a shorter directory filter if the client exceeds it. Cursor fingerprints do not authorize reads.

Return only the first literal match per stored file. PostgreSQL strpos on original text under deterministic C collation selects candidates. Fetch page content under the same scope and size guard. JavaScript indexOf on the untouched string supplies zero-based UTF-16 offsets. Both endpoints of the range have one-based line and UTF-16 column, with the end exclusive. For example, "key" in "const key = 1;" spans offsets [6,9) and columns [7,10). Treat CRLF as one line break consuming two code units, and CR, LF, U+2028 and U+2029 as single breaks. Count the initial BOM, both units of astral characters and each combining mark as stored. Allocate snippet space to the entire match first (maximum 128 scalars), then add same-line context up to 160 scalars with scalar-safe boundaries. Return its absolute UTF-16 start offset. Keep JSON escaping separate from range computation.

M8 can consume the same typed evidence tuple (repository, snapshot, commit, file, range, optional run and symbol). Rehydrate from the pinned content API, validate the range against original text and show the citation in the viewer. A path hit alone supports file identity only. Repository text stays untrusted even when used as model input.

## Cost controls and feasibility gates

- One mode per request. Accept 1–128 Unicode scalars for names, 2–128 for source, max 512 UTF-8 bytes. Reject malformed Unicode, control characters, line separators and whitespace-only input. Preserve meaningful spaces. Cap cursor at 1 KiB before decoding. Do not log queries or source.
- Default 10, maximum 20 hits. One location per result. Clip snippets to 160 Unicode scalars. Cap serialized response at 128 KiB by ending pages early at a whole hit and issuing a cursor for the last emitted hit. Bound metadata as in the existing routes.
- Snapshot candidate budgets: 1,000 files, 256 KiB per file, 20 MiB stored text, or 20,000 symbols per run. Validate persisted counts/sizes before expensive matching and refuse out-of-budget scopes explicitly. No silently incomplete scan. Page-first content fetch caps application input at 5 MiB even for 20 largest hits. LIMIT alone does not cap database scan work.
- Admit at most two searches per process with immediate 429 on saturation. The shared pool in src/lib/db/pool.ts has five clients, a 3 s acquisition/connection timeout and 10 s idle timeout. Two search slots leave three pool positions available to the lock-owning worker and other reads, subject to competition among those callers.
- Start one monotonic 2 s application budget at admission. Include checkout, BEGIN, scope/budget checks, anchor lookup, selection, text fetch, commit and response construction. Browser abort stops UI consumption. Server-observed abort or deadline stops scheduling further work. A pool checkout already pending can outlive the response: keep its slot, handle rejection, and release any late client immediately without beginning work.
- Installed pg 8.23.1 has a client-side query_timeout callback and a separate cancel(client, query) protocol path requiring the active query and a separate connection. The ordinary promise query has no AbortSignal cancellation contract. Neither Promise.race nor AbortController terminates PostgreSQL work. Use server-enforced statement_timeout as the MVP cancellation mechanism. On the same transaction client, set it locally before expensive statements to the smaller of 750 ms and remaining budget minus a cleanup reserve. Recheck elapsed time after every await including timeout setup. If time is exhausted, skip the next data statement. A new statement must never restart the overall budget.
- On abort, stop sending data queries and allow the in-flight command to settle under its server timeout. On SQL failure, including query_canceled, roll back on that client before normal release. After successful COMMIT release once. On uncertain protocol state, transport failure or rollback/cleanup timeout, evict with release(true) (pg-pool 3.14.0 removes the client). Keep the admission slot until checkout and cleanup settle or the connection is discarded, even if the response deadline has elapsed. Use a separate bounded cleanup watchdog for stuck setup/transaction-control commands. Disconnection and eviction cannot guarantee instantaneous backend termination. Use parameter bindings and escaped React text throughout.

### M7.3 benchmark gate before UI work

With explicit owner authorization, use a disposable database containing a maximum eligible snapshot (1,000 files, 20 MiB total, including 256 KiB files). Measure cold and warm no-match, broad, selective, and repeated-page searches, including two readers competing with active indexing. Capture EXPLAIN (ANALYZE, BUFFERS), scanned rows/bytes, sort cost, checkout and end-to-end p95, timeouts and worker progress. Compare first and continuation pages. The 500 ms p95, 750 ms statement cap and 2 s overall budget are provisional. Retain scans if representative worst cases meet the agreed budgets and indexing progresses. Otherwise identify the costly predicate, evaluate a targeted index on the same workload and compare write overhead, storage and latency before proposing a migration. If measurements or permission are unavailable, keep the gate open. Repeat regression and concurrency measurements in M7.5. M7.1 provides no live benchmark results.

## Implementation and acceptance

1. **M7.2 — scope, path and symbols.** Add search parameter/cursor helpers, scoped SQL and Node route alongside existing repository reads. Mock scope and database failures. Test rank ties, foreign and failed snapshots, multiple published versions, partial runs, no-run path access, malformed cursors, wildcards and deterministic page termination.
2. **M7.3 — stored-text retrieval.** Add candidate selection, bounded page text reads, exact range/snippet helpers and cancellation. Test non-JS text, null/empty content, punctuation, repeated matches, BOM, CRLF, Unicode, hostile markup and byte/response limits. In authorized PostgreSQL integration tests compare strpos membership and first position against indexOf, converting PostgreSQL character positions through the original prefix to UTF-16. Assert exact source slices, columns, snippet containment, filtered no-hits and transaction cleanup on cancellation. Complete the pre-UI benchmark gate above.
3. **M7.4 — explorer integration.** Add keyboard-operable search modes, filters, loading/retry, explicit coverage and pagination. Open results through the shared pinned file reader and show evidence in an independent Search preview. Test stale results after file/run/snapshot changes and source selection for older snapshots.
4. **M7.5 — validation and delivery.** Repeat the M7.3 benchmarks and concurrency regressions, verify isolation while reindexing, review resource pressure and conduct a user browser test from query through source citation. Record limitations and any justified index proposal before delivery. Search remains independently usable without AI.

## M7.2 implementation and validation complete

M7.2 implements snapshot-pinned path and published-symbol search. The owner reports the final PostgreSQL run on December 13, 2026 passed 22/22 tests across two files in 2.54 seconds, after the fixture normalization correction and latest SQL/fixture changes. Codex validation passed 512 default tests across 49 files, lint, typecheck, diff checks, and a normal production build in an isolated copy. The build warned that Next.js inferred the parent workspace root due to multiple lockfiles. The then-current integration fixtures covered different-path repeated symbol names, not a same-path/same-position UUID tie. The cursor checksum binds scope but is not an authorization signature; SQL independently verifies its anchor. Subsequent M7.3 benchmark results are recorded below.

The owner pushed M7.2 as `dda5dd3` and synchronized the feature branch with main via `fb785df`.

## M7.3 source search and benchmark

Source mode requires the repository and a successful snapshot, accepts no analysis run, and returns `coverage: { basis: "stored_text", indexedFiles, storedTextFiles, storedTextBytes }` even on an empty result. Stored empty files count toward coverage and cannot match a nonempty query. Null content and paths excluded at ingestion are outside stored-text coverage. Coverage is snapshot-wide regardless of filters.

The scope query checks up to 1,001 persisted rows, rejects stored files with a declared or actual size over 256 KiB and rejects more than 20 MiB of actual stored text before matching. The same repeatable-read transaction scans literals with PostgreSQL `strpos` under `COLLATE "C"`, then retrieves content for at most 20 emitted files (5 MiB). The lookahead row carries no content into the response. The service independently caps retrieved bytes and uses JavaScript `indexOf` to return exclusive UTF-16 coordinates and a same-line snippet. The viewer can use the snapshot ID and file ID with the pinned content route and adapt each location endpoint into `{offset,line,column}`. The response exposes only a bounded snippet, and keeps the 128 KiB JSON cap. Cursor anchors must still match within the authorized filtered snapshot.

### Owner-run benchmark procedure

1. Create a fresh local PostgreSQL database named `repocompass_search_bench` with a dedicated restricted owner. Apply migrations 0001 and 0002 in order with `psql -X -v ON_ERROR_STOP=1 --single-transaction -f <migration>`, using the protected connection setup in [migration instructions](../db/migrations/README.md). Keep this database separate from development and integration and leave it empty. Use PostgreSQL with UTF-8 database encoding. Do not start RepoCompass against it.
2. Set `REPOCOMPASS_SEARCH_BENCHMARK_URL` in the current shell using your local secret handoff and set `$env:REPOCOMPASS_RUN_SEARCH_BENCHMARK = '1'`. Run `npx --no-install vitest run --config vitest.search-benchmark.config.mts` from the repository root. The harness checks the loopback target, database identity, advisory lock and empty repository table before creating fixtures.
3. Review per-mode first observations, warm and continuation p95, client-observed SQL and checkout timing, 503 and observed statement-cancel counts, representative scope/page EXPLAIN ANALYZE BUFFERS JSON, and progress of 20 synthetic indexing batches alongside two search readers. The data covers 1,000 files, 20 MiB of stored text with 64 files at 256 KiB, and 20,000 symbols. Read actual rows, loops, sort and buffer metrics from plans. PostgreSQL exposes buffer activity and estimated row widths, and exact per-query bytes scanned are unavailable. First observation follows seeding and may already be cached. The concurrent writer uses production persistence but simulates indexing locally without GitHub, and its progress is a database-side worker proxy. Timing starts at service admission and includes response decoding, with no HTTP transport. Near-deadline 503 counts are approximate.
4. The harness deletes only its inserted repository UUID and cascaded children on normal teardown. After confirming the database name, discard the dedicated database if a process was interrupted or once measurements are saved. Clear the shell variables with `Remove-Item Env:REPOCOMPASS_SEARCH_BENCHMARK_URL,Env:REPOCOMPASS_RUN_SEARCH_BENCHMARK`.

Repetitive synthetic source is compressible and may underestimate physical I/O for real repositories. The harness writes complete JSON plans and `summary.json` to its reported temporary directory. Vitest fails after reporting metrics and attempting fixture cleanup if a request fails, an observed statement cancellation occurs, a scenario reaches 500 ms p95, an expected continuation is missing, or synthetic indexing does not finish. Broad searches in all three modes and the seeded selective symbol search must produce continuation measurements.

### Initial measurements and symbol query remediation

The owner ran the benchmark on December 13, 2026 at 23:26:14 IST using PostgreSQL 19.0 on Windows. The harness finished in 61.29 seconds with 1/1 Vitest test passing. The data contained 1,000 files, 20,971,520 stored bytes, a maximum file size of 262,144 bytes and 20,000 seeded symbols. The performance gate failed.

| Mode | Warm broad p95 (ms) | Selective p95 (ms) | No-match p95 (ms) | Continuation p95 (ms) | Concurrent broad p95 (ms) | Concurrent no-match p95 (ms) |
|---|---:|---:|---:|---:|---:|---:|
| Path | 20.83 | 19.06 | 22.52 | 23.99 | 35.73 | 33.16 |
| Source | 69.33 | 19.94 | 19.85 | 70.14 | 193.21 | 155.34 |
| Symbol | 771.97 | 773.48 | 774.96 | Unavailable | 787.52 | 787.78 |

All 63 standalone symbol requests and four concurrent symbol requests timed out, for 67 statement timeouts. The symbol scope plan took 0.472 ms and the symbol page plan was unavailable. The timings on those symbol scenarios measure failures. Synthetic indexing persisted all 200 files in 20 batches. The owner cleared the temporary benchmark variables and separately reported 23/23 integration tests passing across two files in 2.77 seconds before remediation.

The previous symbol page query joined file metadata and materialized full JSON and source ranges for up to 20,001 symbols before applying the literal name filter. That work was present even in selective and no-match scenarios. The replacement reads narrow symbol candidates by run and snapshot, checks the 20,000-symbol budget before filtering, then joins file paths for ranking and cursor validation. It constructs the same JSON only after selecting the bounded page. Existing indexes can support run-scoped reads and file and symbol lookups, but their actual use is unconfirmed. The previous page plan is needed to determine join shape, estimate errors, spills, and the effect of fresh statistics. No index or production deadline adjustment was made.

### Owner-run symbol diagnostic and acceptance rerun

Use the same disposable database setup and protected benchmark URL described above. From the repository root in PowerShell:

```powershell
$env:REPOCOMPASS_RUN_SEARCH_BENCHMARK = '1'
$env:REPOCOMPASS_SEARCH_BENCHMARK_DIAGNOSTICS = '1'
npx --no-install vitest run --config vitest.search-benchmark.config.mts
Remove-Item Env:REPOCOMPASS_SEARCH_BENCHMARK_DIAGNOSTICS
npx --no-install vitest run --config vitest.search-benchmark.config.mts
Remove-Item Env:REPOCOMPASS_SEARCH_BENCHMARK_URL,Env:REPOCOMPASS_RUN_SEARCH_BENCHMARK
```

Diagnostic mode saves estimated and actual JSON plans for the baseline and optimized broad, selective and no-match symbol pages, before and after analyzing the synthetic fixture tables. Its five-second per-plan timeout is diagnostic only. The ordinary run keeps the production 750 ms statement limit and two-second request deadline. Compare actual rows and loops against estimates, join methods, JSON placement, buffers, sorts and spills. If an actual plan times out, retain its estimated plan and safe failure category. Successful diagnostic collection leaves acceptance unevaluated. The initial performance gate failed; subsequent owner-reported acceptance is recorded below.

### Second remediation and evidence (December 14, 2026)

The owner captured 23 of 24 plans in 13.72 seconds. The original broad baseline before ANALYZE exceeded the diagnostic five-second cap. All six first-remediation actual plans completed in 81.995–183.621 ms and eliminated the temporary spills seen in the original plans. The next acceptance run still failed in 41.77 seconds. Path and source passed and synthetic indexing finished 200/200 files.

| Symbol scenario | p95 (ms) | Statement cancellations |
|---|---:|---:|
| Broad first observation | 773.67 | 1 |
| Broad warm | 794.73 | 12 of 20 |
| Broad continuation | 368.64 | 0 |
| Selective warm | 276.79 | 0 |
| Selective continuation | 271.57 | 0 |
| No-match warm | 255.43 | 0 |
| Concurrent broad | 254.36 | 0 |
| Concurrent no-match | 166.63 | 0 |

The cancellation count improved from 67 to 13, and broad warm checkout p95 was 0.09 ms. The acceptance plan completed in 312.044 ms. Its 20,000-row candidate CTE took 208.048 ms over a 16.225 ms symbol scan. Counting those materialized candidates took 235.468 ms inclusive. Name hits, ranked hash join and page selection took 20.776, 44.500 and 71.770 ms inclusive. Final projection used 21 indexed symbol and 21 indexed file lookups. No temporary blocks were written. These node timings overlap. The query shape confirms the count forced a folded-name projection and CTE storage for all symbols. The reports do not isolate CPU time per expression or identify which statement was canceled. The acceptance plan estimated the run size accurately at 20,000 but underestimated broad name hits at 6,667. Optimized broad execution after ANALYZE was slower in the sampled diagnostic, so these plans do not establish stale statistics as the cause.

The second remediation counts up to 20,001 scoped row markers independently of name matching. If the persisted count exceeds 20,000, the query rejects the request even with selective filters or no matches. Under budget, the query computes one case-folded substring position and uses its position and character length for exact, prefix and substring ranking. ASCII folding preserves character count. The query keeps authorized run and snapshot scope on both scans. First pages omit anchor lookup and stream ranked rows into the bounded sort, while continuations reuse the ranked set to validate the matching anchor. JSON remains after pagination. Production timeouts, limits and search admission are unchanged.

Use the same commands above. Diagnostic mode now runs four broad first-page and four continuation requests through the service before ANALYZE. Review `symbol-service-timings.json` for statement phases, durations and safe cancellation categories. It also captures two repeatable-read EXPLAIN plans per page type with a 750 ms cap and records planner settings and relation statistics. EXPLAIN and service traces are separate observations. The longer original-versus-current comparison still runs separately before and after diagnostic ANALYZE. Keep the ordinary acceptance run on its separate freshly migrated disposable database for a clean statistics baseline. The subsequent owner-reported acceptance is recorded below.

For a diagnostic run, a previously used `repocompass_search_bench` database may be used after verifying the repository table is empty. Its retained table history, planner statistics and cache state can differ from a new database, so label those results accordingly. For acceptance, provision a newly created local database with the exact guarded name `repocompass_search_bench`, apply both migrations and run acceptance before a diagnostic ANALYZE. Since the name guard accepts one exact name, use separate PostgreSQL instances or drop and recreate the disposable database between runs. Obtain the required database connection and destruction authorization before doing so. The harness never resets the database itself.

The benchmark records service response latency at response arrival. Statement records remain active until client release or eviction and all tracked SQL settles, with a separate three-second collection limit. A timed-out or failed release is marked as incomplete diagnostic settlement and fails acceptance. The settlement wait is recorded separately from response latency.

### Final M7.3 technical acceptance (owner-reported)

On December 14, 2026 at 21:49:55 IST, the owner ran formal acceptance on a freshly recreated and migrated dedicated benchmark database. The test passed 1/1 in 18.50 seconds. All 28 scenarios met the provisional p95 target below 500 ms. Broad warm symbol p95 was 176.2632 ms, compared with 794.734 ms in the preceding failed run; the maximum scenario p95 was 283.737 ms. The fixture contained 1,000 files, 20 MiB stored text, maximum file size 256 KiB, and 20,000 symbols. There were zero statement cancellations, unexpected request failures or incomplete settlements. Concurrent synthetic indexing processed 200/200 files. Production limits remain 750 ms per statement and two seconds per request.

The improved diagnostic run captured 28/28 plans; the separate acceptance run captured 6/6. The owner cleared benchmark variables and verified zero rows in all seven application tables after cleanup. These are local synthetic service-level measurements.

## M7.4 frontend behavior

Search is available beside Code and Dependency after the explorer resolves a successful snapshot. The shared analysis monitor supplies published runs to all workspaces. The controller preserves Search across workspace changes, submits on demand, and handles scope invalidation, cancellation, cursor locking, retries and deduplication. Empty directory scope omits the filter. Language uses the stored label. Coverage is shown on empty results and distinguishes indexed files, stored text and published declarations. The source preview loads by repository, snapshot, file ID and path without expanding a directory or changing Code selection. It validates original UTF-16 ranges before displaying evidence.

The approved desktop and mobile proposals were generated design artifacts. The implementation uses the existing repository and snapshot context, dark surfaces and read-only source viewer. It keeps the desktop results and preview split and the mobile Results / Source switch, with collapsible mobile filters. Files, Commits and Branches destinations, editor tabs and close controls were excluded from the approved scope. The owner reported passing mobile, tablet and general keyboard checks in M7.4.5. Detailed breakpoint, focus and scrolling checks still need individual browser evidence.

## M7.4.5 browser acceptance checklist

Use a running application and a successful indexed repository with known Path and Source matches. Prepare a succeeded or partial published run for Symbol and a snapshot without a published run for the unavailable state. Use a repository with two successful snapshots, results beyond one page, nested files, long paths or snippets, and long source lines. For range checks, use known declaration and literal evidence with astral characters and CRLF. Use controlled delay and failure conditions for timing and retry checks.

| Check | Prerequisites |
| --- | --- |
| At roughly 1440 px, verify the split pane, visible repository and snapshot context, independent results scrolling, and selection beside the source reader. | Running app and indexed snapshot. |
| Resize through tablet widths and both sides of the 760 px breakpoint. At roughly 400 px, verify the Results / Source toggle, collapsible filters, wrapping and no page-wide horizontal overflow. Check long source lines scroll within the viewer. | Running app and indexed snapshot with long content. |
| Repeat Code file selection, symbol outline and Dependency graph selection and navigation. Switch workspaces and confirm Search retains its query, filters, results and preview. | Indexed snapshot and published run with dependencies. |
| Submit Path, Symbol and Source separately, apply language and directory filters, use Clear, and check that typing alone sends no search. Verify case rules, first stored-text match per file and scoped empty results. | Indexed snapshot and published run with known fixtures. |
| Check unavailable Symbol without a published run and visible partial coverage, including on zero matches. | Snapshot without a published run and a partial published run. |
| Paginate and check duplicate prevention and cursor termination. Change snapshot, query or run during pending requests and confirm obsolete results or ranges never appear. | More than one page, two snapshots, two published runs or a controllable run change, and controllable delays. |
| Open a result in an unopened directory. Check no highlight for Path, exclusive declaration and literal ranges for Symbol and Source, and scroll to the correct line. | Nested file with known evidence, published run and a Unicode/CRLF fixture. Use a controlled invalid range to verify the evidence notice. |
| At mobile width, open a result to reveal Source, return to Results, and verify retained list/page scroll, selection and a practical keyboard focus target. Inspect visible focus and status announcements. | Running mobile-width view and a scrolled result list. |
| Exercise initial and continuation loading, capacity/unavailability, file failures and their retries. Inspect console and network errors, failed requests, stale responses and cancellations. | Indexed snapshot and controlled delayed, failed or interrupted responses. |

## M7.4.6A targeted owner-assisted retest

Use the same running development application and indexed RepoCompass snapshot.

1. Open Dependency, confirm the default React Flow credit is visible and legible, and repeat in expanded graph view. Check the console for the attribution warning and verify the ordinary graph controls still work.
2. In Search, use a query with multiple pages, such as Source `function` on the accepted snapshot. Use Tab to focus **Load more** and Enter to activate it through the final page. Check that focus stays on the pending control, then moves to the first new result when the last page arrives. Press Tab to confirm the next result follows in order. If a controlled continuation returns only duplicates, check that focus moves to the Results heading.
3. Repeat the final-page action and move focus to a filter, a result preview, or another workspace before it completes. Confirm the late page leaves focus where the user moved it. If the fixture allows a failed or cancelled continuation, check that the final-page handoff does not run and that retry remains available after a failure.
4. At mobile width, open a result and return to Results. Verify the query, result order, list position and selected-result focus. Repeat from both sides of the responsive breakpoint when possible.

The owner-assisted M7.4.5 checks and the runtime failure before automated navigation are recorded in the [Evidence Pack](EVIDENCE_PACK.md#m745-browser-acceptance-2026-12-15). The targeted retest and independent review closure remain pending.


### M7.4.7 feature-branch delivery

The owner authorized feature-branch delivery while accepting the remaining validation caveats. The 13 owner-assisted M7.4.5 checks cover the earlier Search implementation and do not verify the M7.4.6A remediation. The independent review findings and offline remediation results remain recorded in the Evidence Pack. Independent review closure, automated computer-use validation, the targeted attribution and pagination-focus retests, browser diagnostics, and runtime model verification remain pending.
