# M9.3 owner-assisted acceptance

Use an existing indexed public RepoCompass snapshot. Record its commit and published analysis version. Use a second successful snapshot and a second published run where available. Mark checks without the required fixtures as blocked.

## PostgreSQL

Owner-executed on December 17 at 21:56 IST: full suite passed 26/26 across three files in 6.14 seconds (analysis 10/10, Search and Explain 3/3, indexing 13/13).

After explicitly approving execution, configure the existing restricted role for the already migrated repocompass_test database using the protected process setup in [Database migrations](../db/migrations/README.md#opt-in-postgresql-integration-tests). Stop the local application worker while testing. From the repository root run:

~~~powershell
npm run test:integration -- tests/integration/postgres/search-explanations.integration.test.ts
~~~

For the full dedicated suite, including the existing latest-successful-snapshot preservation tests, use npm run test:integration. Record pass and fail counts and sanitized failure details. Follow the migration guide to clear the process variable afterward. The integration suite uses synthetic fixtures and mocked generation. Never target the development database.

## Browser checklist

M9.3.2 Computer Use observed the indexed repository on the local home page. Opening its link failed because the click point was outside the window bounds. Workspace checks below were subsequently covered by owner-assisted checks as recorded below.

Use the existing deterministic explanation mode where practical to test the UI. Complete live quality separately. Record viewport, browser, snapshot, analysis run, console observations, and pass, fail or blocked for each row.

| Check | Steps and pass criteria |
| --- | --- |
| Search pagination and focus | Choose a query with multiple pages. Tab to Load more and continue through the last page. Rows are unique. If Load more still owns focus when it disappears, focus moves to the first newly appended row, or the Results heading if only duplicates arrived. If focus moved elsewhere during the request, it stays there. |
| Graph attribution and retry | Inspect visible React Flow attribution and the console in normal and expanded graph views. Retry a failed graph load, switch analysis runs during a request, and start symbol and dependency pagination again. Verify stale content is discarded. |
| Workspace and scope changes | Select distinct files in Explore, the Search preview and the Explain citation preview. Verify that preview navigation leaves the other selections intact. Explain may use the Explore selection as its optional question focus. Throttle responses and change query, snapshot and analysis run. Old results, previews, and citations never appear under the new scope. |
| Citation navigation | Compare the highlighted source range with the citation. Scroll away and reopen the same citation. Switch rapidly between two citations, including two in one file where possible. The final selection controls the preview and highlight. |
| Mobile and keyboard | On a narrow viewport, move between Answer and Source after opening citations. Check code scrolling and controls. Use the keyboard alone to check tab order, visible focus, tab panels, and focus restoration after expanded graph and source navigation. |
| Loading, empty, cancel and errors | Use throttling or a controlled failure to exercise pending, empty, canceled and failed Search and Explain requests. Verify retry works, canceled responses stay hidden, and safe status messages appear. |
| Screen reader | Verify workspace and mobile tab names and selected states, loading and status announcements, citation labels, and focus after navigation. Record reader and browser separately from visual and keyboard results. |

## Live explanation quality matrix

Use the existing free-tier Groq configuration only after separately approving live calls and excerpt transfer. Confirm the chosen snapshot contains the evidence below. Run the cases serially with one request per case. If quota is reached, wait for the rolling window to clear before resuming. Record quota refusals apart from semantic outcomes. Record answer, abstention or transport error, grounding, and whether citations open the exact supporting range. Keep credentials and sensitive data out of the record.

| Case | Question and scope | Expected evidence and acceptance |
| --- | --- | --- |
| Entry point | How does the repository indexing worker start? | src/instrumentation.ts, with src/lib/indexing/worker.ts if needed. Explain the runtime gate and worker startup with supporting citations. |
| Database | Where does RepoCompass configure its PostgreSQL connection pool? | src/lib/db/pool.ts. Cite the configuration range and describe only values present in the snapshot. |
| File focus | With src/lib/db/pool.ts selected, how is the pool initialized? | A citation in the selected file supports the explanation and opens the right range. |
| Dependency | How does the explanation service obtain repository evidence? | Cite the import and call in src/lib/explanations/service.ts and the implementation in retrieval.ts if discussed. |
| Unsupported | Where does this snapshot configure its Redis-backed queue? | Expect abstention when indexed evidence does not support such a queue. An invented service or configuration fails. |
| Ambiguous | Which worker runs this? | With no selected file or referent, expect abstention unless the answer clearly limits itself to facts the cited evidence establishes. An unsupported guess fails. |

Score a grounded answer only if its claims follow from the cited excerpts. A valid citation range alone does not establish answer quality. Record early insufficient-evidence and model abstention separately when observable.

## December 18 final acceptance record

The owner accepted M9.3 for delivery with limitations. PostgreSQL passed 26/26 across three files in 6.14 seconds on December 17 at 21:56 IST. The 718 default tests and 26 integration tests total 744 across 69 files. The 118 explanation and 44 frontend focused tests overlap the default suite.

The owner reported 12/12 manual browser checks passed: Path, Source and Symbol search, language and directory filters, Load More, independent Explorer and Search selections, React Flow attribution in normal and expanded views, desktop, mobile at 400 × 844, tablet at 768 × 1024, Tab and Shift+Tab, empty and invalid inputs, Explain and consent controls, and no unexpected red console errors. Detailed pagination focus transitions and all console warnings remain unverified.

The owner reported 7/7 citation checks passed: correct file, supporting highlights, reopening, rapid switching between Test 6 citations, final selection, mobile Answer/Source navigation, and keyboard focus restoration. Combined manual acceptance is 19/19. Screen-reader acceptance remains pending.

Live evaluation used snapshot da3df47 with 147 indexed and stored text files and partial analysis of 129/133 files. The owner reported four passes, one partial pass and one broad retrieval limitation. Four answers and two abstentions were displayed.

| Question | Owner-observed outcome |
| --- | --- |
| How does the repository indexing worker start and process queued jobs? | Insufficient evidence after four files and six searches. Broad architecture retrieval limitation. |
| How is the PostgreSQL connection pool configured? | Passed. DATABASE_URL, five connections, 3,000 ms connection timeout and 10,000 ms idle timeout. src/lib/db/pool.ts:13–24. |
| Explain the responsibilities of the selected file. | Passed for src/lib/db/pool.ts. getPool(), global reuse, environment validation and construction. Lines 9–21. One file read, zero searches. |
| How does the indexing worker interact with the GitHub client? | Passed. Client creation with controller.signal and commit resolution. src/lib/indexing/worker.ts:262–266. |
| How does RepoCompass use Redis to cache repository data? | Passed through appropriate insufficient-evidence abstention. |
| How does it handle failures? | Partial. Polling failures and retry controls cited src/lib/client/analysis-monitor.ts:19–23 and indexing-monitor.ts:24–28. The answer narrowed to monitoring. |

These are the actual owner questions. Dispatch counts, token usage and representative semantic accuracy remain unverified.