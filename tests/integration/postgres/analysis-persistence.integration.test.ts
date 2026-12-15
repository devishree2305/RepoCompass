import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { assertDedicatedIntegrationDatabaseUrl } from "../../../src/lib/db/integration-test-database";
import {
  claimNextQueuedAnalysisRun,
  ANALYSIS_PARSER_VERSION,
  ANALYSIS_PIPELINE_VERSION,
  completeAnalysisRun,
  createAnalysisRun,
  failAnalysisRun,
  getPublishedAnalysisRun,
  persistAnalysisBatch,
  reconcileSuccessfulSnapshots,
  recoverInterruptedAnalysisRuns,
  retryFailedAnalysisRun,
  startAnalysisRun,
} from "../../../src/lib/analysis/persistence";
import { acquireIndexingWorkerLock, INDEXING_WORKER_LOCK_KEY } from "../../../src/lib/indexing/worker-lock";
import { processClaimedAnalysisRun, type AnalysisWorkerDependencies } from "../../../src/lib/analysis/worker";
import { analyzeSnapshotFiles } from "../../../src/lib/analysis/repository-analysis";
import { decodeAnalysisCursor, getAnalysisStatus, getAnalysisSymbols, getFileDependencies, getDependencyGraph } from "../../../src/lib/analysis/read-api";
import { search } from "../../../src/lib/search/service";
import { cursorFor, parseSearch } from "../../../src/lib/search/params";
import { pageSql } from "../../../src/lib/search/query";
import { classifyRepositoryFile } from "../../../src/lib/indexing/file-selection";
import parserCore from "../../../src/lib/analysis/typescript-parser-core.cjs";
import type { AnalysisReferenceInput } from "../../../src/lib/analysis/persistence";
import type { ParseSummary } from "../../../src/lib/analysis/types";

const connectionString = assertDedicatedIntegrationDatabaseUrl(process.env.REPOCOMPASS_TEST_DATABASE_URL);
let pool: Pool | undefined;
const repositoryIds: string[] = [];

beforeAll(async () => {
  pool = new Pool({ connectionString, max: 3, connectionTimeoutMillis: 3_000 });
  const identity = await pool.query<{ database: string }>("SELECT current_database() AS database");
  if (identity.rows[0]?.database !== "repocompass_test") throw new Error("Analysis integration tests require repocompass_test.");
  const schema = await pool.query<{ present: boolean }>(
    `SELECT to_regclass('public.analysis_runs') IS NOT NULL
      AND to_regclass('public.analysis_file_results') IS NOT NULL
      AND to_regclass('public.analysis_symbols') IS NOT NULL
      AND to_regclass('public.analysis_references') IS NOT NULL AS present`,
  );
  if (!schema.rows[0]?.present) throw new Error("Apply migration 0002 to repocompass_test before analysis integration tests.");
});

afterEach(async () => {
  if (pool && repositoryIds.length) await pool.query("DELETE FROM repositories WHERE id = ANY($1::uuid[])", [repositoryIds.splice(0)]);
});
afterAll(async () => { await pool?.end(); pool = undefined; });

function db(): Pool { if (!pool) throw new Error("Integration database setup did not complete."); return pool; }

async function fixtureSnapshot(filePaths: string[]): Promise<{ repositoryId: string; snapshotId: string; fileIds: Map<string, string> }> {
  const repositoryId = randomUUID();
  const suffix = repositoryId.replaceAll("-", "").slice(0, 12);
  const owner = `analysis-${suffix}`; const name = `fixture-${suffix}`;
  await db().query("INSERT INTO repositories (id, github_repo_id, owner, name, canonical_full_name) VALUES ($1,$2,$3,$4,$5)", [repositoryId, `${Date.now()}${Math.floor(Math.random() * 1000)}`, owner, name, `${owner}/${name}`]);
  repositoryIds.push(repositoryId);
  const snapshotId = randomUUID();
  await db().query(
    `INSERT INTO indexing_jobs (id, repository_id, status, requested_ref, commit_sha, files_total, files_processed, started_at, finished_at)
     VALUES ($1,$2,'succeeded','main',$3,$4,$4,now(),now())`, [snapshotId, repositoryId, "b".repeat(40), filePaths.length],
  );
  const fileIds = new Map<string, string>();
  for (const path of filePaths) {
    const fileId = randomUUID(); fileIds.set(path, fileId);
    const { extension } = classifyRepositoryFile(path);
    await db().query(
      `INSERT INTO repository_files (id,indexing_job_id,path,extension,file_type,language,size_bytes)
       VALUES ($1,$2,$3,$4,'source','TypeScript',0)`, [fileId, snapshotId, path, extension],
    );
  }
  return { repositoryId, snapshotId, fileIds };
}

const range = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 12, line: 1, column: 13 } };
function summary(withImport = false, withDiagnostic = true): ParseSummary {
  const reference = { kind: "import" as const, specifier: "./target", specifierTruncated: false, typeOnly: false, bindings: [{ kind: "named" as const, imported: "value", local: "value" }], range };
  return {
    language: "typescript", scriptKind: "ts", symbols: [{ name: "value", kind: "variable", export: { declarationModifier: false, default: false, exportedNames: [] }, range }],
    moduleReferences: withImport ? [reference] : [], diagnostics: withDiagnostic ? [{ code: 1005, start: 4, length: 1 }] : [], astNodesVisited: 9,
    traversalTruncated: false, symbolsTruncated: false, moduleReferencesTruncated: false, bindingsTruncated: false,
    boundedValuesTruncated: false, diagnosticsTruncated: false, resultTruncated: false,
  };
}
function internalRef(parse: ParseSummary, targetFileId: string): AnalysisReferenceInput {
  const reference = parse.moduleReferences[0];
  return { reference, resolution: { kind: reference.kind, specifier: reference.specifier, specifierTruncated: false, status: "internal", targetPath: "src/target.ts", range }, targetFileId };
}

describe("analysis persistence PostgreSQL integration", () => {
  it("finds the first literal stored-text hit per file with UTF-16 evidence and scoped pagination", async () => {
    const fixture = await fixtureSnapshot(["src/a.ts", "src/b.md", "src/missing.ts", "src/empty.ts", "src2/c.ts"]);
    const content = "\ufefflead\r\n𐐀e\u0301%_Key %_Key\u2028after";
    for (const [path, value] of [["src/a.ts", content], ["src/b.md", "%_Key"], ["src/empty.ts", ""], ["src2/c.ts", "%_key"]]) {
      await db().query("UPDATE repository_files SET content=$2,size_bytes=$3,content_sha256=$4,language=$5 WHERE id=$1",
        [fixture.fileIds.get(path), value, Buffer.byteLength(value), createHash("sha256").update(value).digest("hex"),
          path.endsWith(".md") ? null : "TypeScript"]);
    }
    const url = new URL("http://localhost/search");
    url.search = new URLSearchParams({ snapshotId: fixture.snapshotId, mode: "source", q: "%_Key", limit: "1" }).toString();
    const lookup = (request: URL, repositoryId = fixture.repositoryId) =>
      search(parseSearch(repositoryId, request)!, new AbortController().signal, () => db().connect());
    const firstResponse = await lookup(url);
    expect(firstResponse.status).toBe(200);
    const first = await firstResponse.json();
    const offset = content.indexOf("%_Key");
    const postgres = await db().query<{ pos: number }>('SELECT strpos($1::text COLLATE "C",$2::text) AS pos', [content, "%_Key"]);
    expect([...content].slice(0, postgres.rows[0].pos - 1).join("").length).toBe(offset);
    expect(first).toMatchObject({ analysisRunId: null, snapshotId: fixture.snapshotId,
      coverage: { basis: "stored_text", indexedFiles: 5, storedTextFiles: 4 },
      items: [{ path: "src/a.ts", location: { startOffset: offset, endOffset: offset + 5, startLine: 2, endLine: 2, startColumn: 5, endColumn: 10 } }] });
    expect(first.items[0]).not.toHaveProperty("content");
    expect(first.nextCursor).toBeTruthy();
    const next = new URL(url); next.searchParams.set("cursor", first.nextCursor);
    expect(await (await lookup(next)).json()).toMatchObject({ items: [{ path: "src/b.md" }], nextCursor: null });
    expect((await lookup(url, randomUUID())).status).toBe(404);
    url.searchParams.set("directory", "src");
    url.searchParams.set("language", "TypeScript");
    expect(await (await lookup(url)).json()).toMatchObject({ items: [{ path: "src/a.ts" }], nextCursor: null });
    url.searchParams.set("q", "%_key");
    expect(await (await lookup(url)).json()).toMatchObject({ items: [], nextCursor: null,
      coverage: { indexedFiles: 5, storedTextFiles: 4 } });
    await db().query("UPDATE repository_files SET size_bytes=262145 WHERE id=$1", [fixture.fileIds.get("src/a.ts")]);
    expect((await lookup(url)).status).toBe(503);
    await db().query("UPDATE indexing_jobs SET status='failed',error_code='test_error' WHERE id=$1", [fixture.snapshotId]);
    expect((await lookup(url)).status).toBe(404);
  });
  it("orders literal path tiers, filters directories and rejects inaccessible snapshots", async () => {
    const paths = ["base", "src/Base", "base-extra", "base/child", "z/subbase", "src/a%_界.ts", "src2/a%_界.ts"];
    const f = await fixtureSnapshot(paths);
    const lookup = async (q: string, extra = "", repositoryId = f.repositoryId) => {
      const url = new URL("http://localhost/search?mode=path&snapshotId=" + f.snapshotId + "&q=" + encodeURIComponent(q) + extra);
      return search(parseSearch(repositoryId,url)!, new AbortController().signal, () => db().connect());
    };
    const found: string[] = [];
    let cursor = "";
    let terminated = false;
    for (let i=0; i<6; i++) {
      const res = await lookup("bAsE","&limit=1"+cursor);
      expect(res.status).toBe(200);
      const page=await res.json();
      found.push(...page.items.map((item: {path:string}) => item.path));
      if (!page.nextCursor) { terminated = true; break; }
      cursor="&cursor="+page.nextCursor;
    }
    expect(found).toEqual(paths.slice(0,5));
    expect(terminated).toBe(true);
    expect(new Set(found).size).toBe(found.length);
    expect((await (await lookup("src/Base")).json()).items).toMatchObject([{path:"src/Base"}]);
    expect((await (await lookup("%_界","&directory=src&language=TypeScript")).json()).items).toMatchObject([{path:paths[5]}]);
    const cursorScope = parseSearch(f.repositoryId,new URL("http://localhost/search?mode=path&snapshotId="+f.snapshotId+"&q=base"))!;
    expect((await lookup("base","&cursor="+cursorFor(cursorScope,randomUUID()))).status).toBe(400);
    expect((await lookup("base","",randomUUID())).status).toBe(404);
    for (const state of ["failed","queued"]) {
      await db().query("UPDATE indexing_jobs SET status=$1, started_at=CASE WHEN $1='queued' THEN NULL ELSE started_at END, finished_at=CASE WHEN $1='queued' THEN NULL ELSE finished_at END, error_code=CASE WHEN $1='failed' THEN 'test_error' ELSE NULL END WHERE id=$2",[state,f.snapshotId]);
      expect((await lookup("base")).status).toBe(404);
    }
  });
  it("reads only a published run and provides stable symbols, references, and bounded graph data", async () => {
    const fixture = await fixtureSnapshot(["src/main.ts", "src/target.ts"]);
    const created = await createAnalysisRun({ repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, pipelineVersion: "read-api-integration", parserVersion: "5.9.3", filesTotal: 2 }, { pool: db() });
    if (created.kind !== "ok") throw new Error("Expected a read API integration run.");
    await startAnalysisRun(created.value.run.id, { pool: db() });
    const parsed = summary(true, false);
    const sourceId = fixture.fileIds.get("src/main.ts")!;
    const targetId = fixture.fileIds.get("src/target.ts")!;
    expect((await persistAnalysisBatch(created.value.run.id, [
      { fileId: sourceId, outcome: "parsed", analysis: parsed, references: [internalRef(parsed, targetId)] },
      { fileId: targetId, outcome: "parsed", analysis: summary(false, false), references: [] },
    ], { pool: db() })).kind).toBe("ok");
    const coverage = { complete: true, totalFiles: 2, analyzedFiles: 2, skippedFileCount: 0, skippedFiles: [], skippedPathSamplesTruncated: false, processedReferenceCount: 1, skippedReferenceCount: 0, incompleteReasons: [] };
    await completeAnalysisRun(created.value.run.id, coverage, { pool: db() });

    const newer = await createAnalysisRun({ repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, pipelineVersion: ANALYSIS_PIPELINE_VERSION, parserVersion: ANALYSIS_PARSER_VERSION, filesTotal: 2 }, { pool: db() });
    if (newer.kind !== "ok") throw new Error("Expected a queued current-version run.");
    const status = await getAnalysisStatus(fixture.repositoryId, fixture.snapshotId, { pool: db() });
    expect(status).toMatchObject({ kind: "ok", value: { state: "queued", runCount: 2, runsTruncated: false, recommendedPublishedRunId: created.value.run.id } });
    expect(status.kind === "ok" && status.value.runs).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.value.run.id, status: "succeeded" }), expect.objectContaining({ id: newer.value.run.id, status: "queued" })]));
    expect(await getAnalysisSymbols({ scope: { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, analysisRunId: newer.value.run.id }, fileId: null, limit: 20, cursor: null }, { pool: db() })).toEqual({ kind: "not_found" });
    const findSymbol = async (runId: string, q: string) => {
      const url = new URL("http://localhost/search?mode=symbol&limit=1&snapshotId="+fixture.snapshotId+"&analysisRunId="+runId+"&q="+encodeURIComponent(q));
      return search(parseSearch(fixture.repositoryId,url)!, new AbortController().signal, () => db().connect());
    };
    for (const q of ["VALUE","Va","alu"]) {
      const page=await (await findSymbol(created.value.run.id,q)).json();
      expect(page).toMatchObject({analysisRunId:created.value.run.id,items:[{path:"src/main.ts",name:"value",range}]});
      expect(page.nextCursor).toBeTruthy();
    }
    const symbolFirst = await (await findSymbol(created.value.run.id,"value")).json();
    const nextUrl = new URL("http://localhost/search?mode=symbol&limit=1&snapshotId="+fixture.snapshotId+"&analysisRunId="+created.value.run.id+"&q=value&cursor="+symbolFirst.nextCursor);
    const symbolSecond = await (await search(parseSearch(fixture.repositoryId,nextUrl)!,new AbortController().signal,() => db().connect())).json();
    expect(symbolSecond.items).toMatchObject([{path:"src/target.ts",name:"value"}]);
    expect(symbolSecond.nextCursor).toBeNull();
    expect(symbolSecond.items[0].symbolId).not.toBe(symbolFirst.items[0].symbolId);
    const foreign = await fixtureSnapshot(["src/foreign.ts"]);
    const foreignUrl = new URL("http://localhost/search?mode=symbol&snapshotId="+foreign.snapshotId+"&analysisRunId="+created.value.run.id+"&q=value");
    expect((await search(parseSearch(foreign.repositoryId,foreignUrl)!,new AbortController().signal,() => db().connect())).status).toBe(404);
    foreignUrl.searchParams.set("snapshotId",fixture.snapshotId);
    expect((await search(parseSearch(foreign.repositoryId,foreignUrl)!,new AbortController().signal,() => db().connect())).status).toBe(404);
    expect((await findSymbol(newer.value.run.id,"value")).status).toBe(404);
    const first = await getAnalysisSymbols({ scope: { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, analysisRunId: created.value.run.id }, fileId: null, limit: 1, cursor: null }, { pool: db() });
    expect(first.kind).toBe("ok");
    if (first.kind !== "ok" || !first.value.nextCursor) throw new Error("Expected a second symbol page.");
    const cursor = decodeAnalysisCursor(first.value.nextCursor, { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, analysisRunId: created.value.run.id, filter: "" });
    expect(cursor).not.toBeNull();
    const second = await getAnalysisSymbols({ scope: { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, analysisRunId: created.value.run.id }, fileId: null, limit: 1, cursor }, { pool: db() });
    expect(second).toMatchObject({ kind: "ok", value: { items: [{ file: { path: "src/target.ts" } }], nextCursor: null } });
    expect(await getFileDependencies({ scope: { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, analysisRunId: created.value.run.id }, fileId: sourceId, direction: "outgoing", limit: 20, cursor: null }, { pool: db() })).toMatchObject({ kind: "ok", value: { items: [{ resolutionStatus: "internal", target: { fileId: targetId, path: "src/target.ts" } }] } });
    expect(await getFileDependencies({ scope: { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, analysisRunId: created.value.run.id }, fileId: targetId, direction: "incoming", limit: 20, cursor: null }, { pool: db() })).toMatchObject({ kind: "ok", value: { items: [{ source: { fileId: sourceId, path: "src/main.ts" } }] } });
    const graph = await getDependencyGraph(
      { scope: { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, analysisRunId: created.value.run.id }, nodeLimit: 20, edgeLimit: 20 },
      { pool: db() },
    );
    expect(graph).toMatchObject({ kind: "ok", value: { graph: { nodes: [{ path: "src/main.ts" }, { path: "src/target.ts" }], edges: [{ sourcePath: "src/main.ts", targetPath: "src/target.ts", referenceCount: 1 }], cycles: { basis: "complete_persisted_analysis", absenceIsMeaningful: true } } } });
    await db().query("UPDATE analysis_runs SET status='partial', coverage_complete=false, coverage_reasons=$2::jsonb WHERE id=$1", [created.value.run.id, JSON.stringify(["unsupported_language", "x".repeat(101)])]);
    const emptyPartial = await (await findSymbol(created.value.run.id,"no-such-symbol")).json();
    expect(emptyPartial).toMatchObject({items:[],nextCursor:null,coverage:{status:"partial",complete:false,indexedFiles:2,totalFiles:2,analyzedFiles:2,skippedFiles:0,reasons:["unsupported_language"],reasonsTruncated:true}});

    // Add a same-path, same-position tie and names whose tiers override path order.
    const additionalIds = [randomUUID(), randomUUID(), randomUUID()];
    await db().query(`INSERT INTO analysis_symbols (id,run_id,snapshot_id,file_id,file_result_id,ordinal,name,kind,export_metadata,
       start_offset,end_offset,start_line,start_column,end_line,end_column)
      SELECT extra.id,s.run_id,s.snapshot_id,s.file_id,s.file_result_id,s.ordinal+extra.n::int,extra.name,s.kind,s.export_metadata,
       s.start_offset,s.end_offset,s.start_line,s.start_column,s.end_line,s.end_column
      FROM analysis_symbols s CROSS JOIN unnest($2::uuid[], $3::text[]) WITH ORDINALITY extra(id,name,n)
      WHERE s.id=$1`, [symbolFirst.items[0].symbolId, additionalIds, ["VALUE", "valueSuffix", "prefixValue"]]);
    const traversal = new URL(nextUrl);
    traversal.searchParams.delete("cursor");
    const traversed: string[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await search(parseSearch(fixture.repositoryId,traversal)!,new AbortController().signal,() => db().connect());
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(page.items).toHaveLength(1);
      traversed.push(page.items[0].symbolId);
      if (i === 4) expect(page.nextCursor).toBeNull();
      else {
        expect(page.nextCursor).toBeTruthy();
        traversal.searchParams.set("cursor", page.nextCursor);
      }
    }
    expect(traversed).toEqual([
      ...[symbolFirst.items[0].symbolId, additionalIds[0]].sort(),
      symbolSecond.items[0].symbolId, additionalIds[1], additionalIds[2],
    ]);
    traversal.searchParams.delete("cursor");
    traversal.searchParams.set("q", "suffix");
    const scopedCursor = parseSearch(fixture.repositoryId, traversal)!;
    traversal.searchParams.set("cursor", cursorFor(scopedCursor, additionalIds[0]));
    expect((await search(parseSearch(fixture.repositoryId,traversal)!,new AbortController().signal,() => db().connect())).status).toBe(400);
    const filtered = new URL(traversal);
    filtered.searchParams.delete("cursor");
    filtered.searchParams.set("q", "value");
    filtered.searchParams.set("directory", "src");
    filtered.searchParams.set("language", "TypeScript");
    expect((await (await search(parseSearch(fixture.repositoryId, filtered)!, new AbortController().signal, () => db().connect())).json()).items).toHaveLength(1);
    const otherDirectory = new URL(filtered);
    otherDirectory.searchParams.set("directory", "src2");
    otherDirectory.searchParams.set("cursor", cursorFor(parseSearch(fixture.repositoryId, otherDirectory)!, additionalIds[0]));
    expect((await search(parseSearch(fixture.repositoryId, otherDirectory)!, new AbortController().signal, () => db().connect())).status).toBe(400);
    const wrongLanguage = new URL(filtered);
    wrongLanguage.searchParams.set("language", "JavaScript");
    expect((await (await search(parseSearch(fixture.repositoryId, wrongLanguage)!, new AbortController().signal, () => db().connect())).json()).items).toEqual([]);

    // Deliberately leave the run counter unchanged to prove the guard counts persisted rows.
    await db().query(`INSERT INTO analysis_symbols (id,run_id,snapshot_id,file_id,file_result_id,ordinal,name,kind,export_metadata,
      start_offset,end_offset,start_line,start_column,end_line,end_column)
      SELECT gen_random_uuid(),s.run_id,s.snapshot_id,s.file_id,s.file_result_id,n+10,'overflow',s.kind,s.export_metadata,
        s.start_offset,s.end_offset,s.start_line,s.start_column,s.end_line,s.end_column
      FROM analysis_symbols s CROSS JOIN generate_series(1,19996) n WHERE s.id=$1`, [additionalIds[0]]);
    for (const q of ["valueSuffix", "no-such-symbol"]) {
      const args = [fixture.repositoryId, fixture.snapshotId, created.value.run.id, q, null, null, null, 2];
      expect((await db().query(pageSql("symbol"), args)).rows).toEqual([{ bounded: false, valid: true, items: [] }]);
      expect((await findSymbol(created.value.run.id, q)).status).toBe(503);
    }
  });

  it("reconciles and executes a snapshot-pinned synthetic analysis under the worker advisory lock", async () => {
    const fixture = await fixtureSnapshot(["src/main.ts", "src/target.ts"]);
    const main = 'import { answer } from "./target"; export const result = answer;';
    const target = "export const answer = 42;";
    await db().query("UPDATE repository_files SET content = $2, size_bytes = $3, content_sha256 = $4 WHERE id = $1", [fixture.fileIds.get("src/main.ts"), main, Buffer.byteLength(main), createHash("sha256").update(main).digest("hex")]);
    await db().query("UPDATE repository_files SET content = $2, size_bytes = $3, content_sha256 = $4 WHERE id = $1", [fixture.fileIds.get("src/target.ts"), target, Buffer.byteLength(target), createHash("sha256").update(target).digest("hex")]);

    const acquired = await acquireIndexingWorkerLock(db());
    if (acquired.kind !== "acquired") throw new Error("Stop other RepoCompass worker processes before this integration test.");
    try {
      const reconciled = await reconcileSuccessfulSnapshots({ workerSession: acquired.lock.session, repositoryId: fixture.repositoryId });
      expect(reconciled).toEqual({ kind: "reconciled", examined: 1, scheduled: 1 });
      expect(await reconcileSuccessfulSnapshots({ workerSession: acquired.lock.session, repositoryId: fixture.repositoryId })).toEqual({ kind: "reconciled", examined: 0, scheduled: 0 });
      const claimed = await claimNextQueuedAnalysisRun({ workerSession: acquired.lock.session });
      expect(claimed.kind).toBe("claimed");
      if (claimed.kind !== "claimed") return;

      const parser = { parse: async ({ fileName, sourceText }: { fileName: string; sourceText: string }) => parserCore.parseSource(fileName, sourceText) };
      const dependencies: AnalysisWorkerDependencies = {
        createParser: () => ({ ...parser, dispose: async () => undefined }),
        analyze: analyzeSnapshotFiles,
        persistBatch: (id, files, workerSession) => persistAnalysisBatch(id, files, { workerSession }),
        complete: (id, coverage, workerSession) => completeAnalysisRun(id, coverage, { workerSession }),
        fail: (id, code, workerSession) => failAnalysisRun(id, code, { workerSession }),
        retry: (id, workerSession) => retryFailedAnalysisRun(id, { workerSession }),
      };
      expect(await processClaimedAnalysisRun(claimed.run, acquired.lock.session, new AbortController().signal, dependencies)).toBe("completed");
      const state = await db().query<{ status: string; files_total: number; files_processed: number; files_analyzed: number; references_total: number }>(
        "SELECT status, files_total, files_processed, files_analyzed, references_total FROM analysis_runs WHERE id = $1", [claimed.run.id],
      );
      expect(state.rows[0]).toMatchObject({ status: "succeeded", files_total: 2, files_processed: 2, files_analyzed: 2, references_total: 1 });
      const reference = await db().query<{ target_file_id: string }>("SELECT target_file_id FROM analysis_references WHERE run_id = $1", [claimed.run.id]);
      expect(reference.rows[0]?.target_file_id).toBe(fixture.fileIds.get("src/target.ts"));
    } finally {
      await acquired.lock.release();
    }
  });

  it("atomically claims two different runs and recovers only the selected stale attempt", async () => {
    const first = await fixtureSnapshot(["src/a.ts"]);
    const second = await fixtureSnapshot(["src/b.ts"]);
    const firstRun = await createAnalysisRun({ repositoryId: first.repositoryId, snapshotId: first.snapshotId, pipelineVersion: "claim-test-a", parserVersion: "5.9.3", filesTotal: 1 }, { pool: db() });
    const secondRun = await createAnalysisRun({ repositoryId: second.repositoryId, snapshotId: second.snapshotId, pipelineVersion: "claim-test-b", parserVersion: "5.9.3", filesTotal: 1 }, { pool: db() });
    if (firstRun.kind !== "ok" || secondRun.kind !== "ok") throw new Error("Expected queued analysis fixtures.");
    const [claimA, claimB] = await Promise.all([
      claimNextQueuedAnalysisRun({ pool: db(), snapshotId: first.snapshotId }),
      claimNextQueuedAnalysisRun({ pool: db(), snapshotId: first.snapshotId }),
    ]);
    expect([claimA.kind, claimB.kind].sort()).toEqual(["claimed", "empty"]);
    const claimed = claimA.kind === "claimed" ? claimA : claimB.kind === "claimed" ? claimB : null;
    if (!claimed) throw new Error("Exactly one concurrent claim should own the queued run.");
    const other = await claimNextQueuedAnalysisRun({ pool: db(), snapshotId: second.snapshotId });
    expect(other).toMatchObject({ kind: "claimed", run: { id: secondRun.value.run.id } });

    const acquired = await acquireIndexingWorkerLock(db());
    if (acquired.kind !== "acquired") throw new Error("Stop other RepoCompass worker processes before recovery integration checks.");
    try {
      const recovered = await recoverInterruptedAnalysisRuns(acquired.lock.session, { runId: claimed.run.id });
      expect(recovered).toEqual({ kind: "recovered", requeued: 1, failed: 0 });
      const state = await db().query<{ status: string; files_processed: number; attempt_count: number }>("SELECT status, files_processed, attempt_count FROM analysis_runs WHERE id = $1", [claimed.run.id]);
      expect(state.rows[0]).toMatchObject({ status: "queued", files_processed: 0, attempt_count: 1 });
      const untouched = await db().query<{ status: string }>("SELECT status FROM analysis_runs WHERE id = $1", [other.kind === "claimed" ? other.run.id : "00000000-0000-4000-8000-000000000000"]);
      expect(untouched.rows[0]?.status).toBe("running");
    } finally {
      await acquired.lock.release();
    }
  });

  it("rolls back an in-flight analysis write if the advisory lock disappears before commit", async () => {
    const fixture = await fixtureSnapshot(["src/main.ts"]);
    const created = await createAnalysisRun({ repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, pipelineVersion: "lock-loss-test", parserVersion: "5.9.3", filesTotal: 1 }, { pool: db() });
    if (created.kind !== "ok") throw new Error("Expected a lock-loss fixture run.");
    await startAnalysisRun(created.value.run.id, { pool: db() });
    const acquired = await acquireIndexingWorkerLock(db());
    if (acquired.kind !== "acquired") throw new Error("Stop other RepoCompass worker processes before this integration test.");
    try {
      let ownershipChecks = 0;
      const workerSession = {
        client: acquired.lock.client,
        async assertHeld() {
          ownershipChecks += 1;
          if (ownershipChecks < 3) return true;
          await acquired.lock.client.query(
            "SELECT pg_advisory_unlock($1::integer, $2::integer)",
            [INDEXING_WORKER_LOCK_KEY.namespace, INDEXING_WORKER_LOCK_KEY.id],
          );
          return false;
        },
      };
      expect(await persistAnalysisBatch(created.value.run.id, [{ fileId: fixture.fileIds.get("src/main.ts")!, outcome: "parsed", analysis: summary(false, false), references: [] }], { workerSession })).toEqual({ kind: "worker_lock_lost" });
      expect(ownershipChecks).toBe(3);
      const rows = await db().query("SELECT id FROM analysis_file_results WHERE run_id = $1", [created.value.run.id]);
      expect(rows.rowCount).toBe(0);
    } finally {
      await acquired.lock.release();
    }
  });

  it("persists an idempotent run, exact parser evidence, and publishes complete coverage", async () => {
    const fixture = await fixtureSnapshot(["src/main.ts", "src/target.ts"]);
    const input = { repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 1 };
    const created = await createAnalysisRun(input, { pool: db() });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") return;
    expect(created.value.created).toBe(true);
    const duplicate = await createAnalysisRun(input, { pool: db() });
    expect(duplicate.kind).toBe("ok");
    if (duplicate.kind !== "ok") return;
    expect(duplicate.value.created).toBe(false);
    expect(duplicate.value.run.id).toBe(created.value.run.id);

    expect((await startAnalysisRun(created.value.run.id, { pool: db() })).kind).toBe("ok");
    const parsed = summary(true);
    const batch = await persistAnalysisBatch(created.value.run.id, [{ fileId: fixture.fileIds.get("src/main.ts")!, outcome: "partial", analysis: parsed, references: [internalRef(parsed, fixture.fileIds.get("src/target.ts")!)] }], { pool: db() });
    expect(batch).toMatchObject({ kind: "ok", value: { filesProcessed: 1, filesAnalyzed: 1, symbolsInserted: 1, referencesInserted: 1 } });
    const completed = await completeAnalysisRun(created.value.run.id, { complete: false, totalFiles: 1, analyzedFiles: 1, skippedFileCount: 0, skippedFiles: [], skippedPathSamplesTruncated: false, processedReferenceCount: 1, skippedReferenceCount: 0, incompleteReasons: ["parser_diagnostics"] }, { pool: db() });
    expect(completed).toMatchObject({ kind: "ok", value: { status: "partial", coverageComplete: false, coverageReasons: ["parser_diagnostics"] } });
    expect(await getPublishedAnalysisRun(fixture.snapshotId, "m6.2", "5.9.3", { pool: db() })).toMatchObject({ kind: "ok", value: { id: created.value.run.id, status: "partial" } });
    const rows = await db().query<{ offsets: number[] }>("SELECT ARRAY[start_offset,end_offset,start_line,start_column,end_line,end_column] AS offsets FROM analysis_symbols WHERE run_id = $1", [created.value.run.id]);
    expect(rows.rows[0].offsets).toEqual([0, 12, 1, 1, 1, 13]);
    const ref = await db().query<{ target_file_id: string; status: string }>("SELECT target_file_id, resolution_status AS status FROM analysis_references WHERE run_id = $1", [created.value.run.id]);
    expect(ref.rows[0]).toEqual({ target_file_id: fixture.fileIds.get("src/target.ts"), status: "internal" });

    const nextVersion = await createAnalysisRun({ ...input, pipelineVersion: "m6.3-next" }, { pool: db() });
    if (nextVersion.kind !== "ok") throw new Error("Expected another versioned analysis run.");
    await startAnalysisRun(nextVersion.value.run.id, { pool: db() });
    await persistAnalysisBatch(nextVersion.value.run.id, [{ fileId: fixture.fileIds.get("src/main.ts")!, outcome: "parsed", analysis: summary(false, false), references: [] }], { pool: db() });
    const completeCoverage = { complete: true, totalFiles: 1, analyzedFiles: 1, skippedFileCount: 0, skippedFiles: [], skippedPathSamplesTruncated: false, processedReferenceCount: 0, skippedReferenceCount: 0, incompleteReasons: [] };
    expect((await completeAnalysisRun(nextVersion.value.run.id, completeCoverage, { pool: db() })).kind).toBe("ok");
    expect(await getPublishedAnalysisRun(fixture.snapshotId, "m6.2", "5.9.3", { pool: db() })).toMatchObject({ kind: "ok", value: { id: created.value.run.id, status: "partial" } });
  });

  it("rejects internal targets outside the run snapshot and enforces the composite target foreign key", async () => {
    const source = await fixtureSnapshot(["src/main.ts"]);
    const foreign = await fixtureSnapshot(["src/target.ts"]);
    const created = await createAnalysisRun({ repositoryId: source.repositoryId, snapshotId: source.snapshotId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 1 }, { pool: db() });
    if (created.kind !== "ok") throw new Error("Expected test run creation.");
    await startAnalysisRun(created.value.run.id, { pool: db() });
    const parsed = summary(true);
    const result = await persistAnalysisBatch(created.value.run.id, [{ fileId: source.fileIds.get("src/main.ts")!, outcome: "partial", analysis: parsed, references: [internalRef(parsed, foreign.fileIds.get("src/target.ts")!)] }], { pool: db() });
    expect(result).toEqual({ kind: "snapshot_target_conflict" });
    const rows = await db().query("SELECT id FROM analysis_file_results WHERE run_id = $1", [created.value.run.id]);
    expect(rows.rowCount).toBe(0);

    const resultId = randomUUID();
    await db().query(
      `INSERT INTO analysis_file_results (id,run_id,snapshot_id,file_id,outcome,parser_language,parser_script_kind)
       VALUES ($1,$2,$3,$4,'parsed','typescript','ts')`,
      [resultId, created.value.run.id, source.snapshotId, source.fileIds.get("src/main.ts")],
    );
    await expect(db().query(
      `INSERT INTO analysis_references (id,run_id,snapshot_id,source_file_id,source_file_result_id,target_file_id,ordinal,
        kind,specifier,specifier_truncated,resolution_status,type_only,bindings,start_offset,end_offset,start_line,start_column,end_line,end_column)
       VALUES ($1,$2,$3,$4,$5,$6,0,'import','./target',false,'internal',false,'[]'::jsonb,0,12,1,1,1,13)`,
      [randomUUID(), created.value.run.id, source.snapshotId, source.fileIds.get("src/main.ts"), resultId, foreign.fileIds.get("src/target.ts")],
    )).rejects.toMatchObject({ code: "23503", constraint: "analysis_references_target_snapshot_fkey" });
  });

  it("persists explicit unsupported-file outcomes and publishes accounted-for incomplete coverage", async () => {
    const fixture = await fixtureSnapshot(["src/legacy.ts"]);
    const created = await createAnalysisRun({ repositoryId: fixture.repositoryId, snapshotId: fixture.snapshotId, pipelineVersion: "m6.2", parserVersion: "unsupported-case", filesTotal: 1 }, { pool: db() });
    if (created.kind !== "ok") throw new Error("Expected unsupported-file analysis run.");
    await startAnalysisRun(created.value.run.id, { pool: db() });
    expect(await persistAnalysisBatch(created.value.run.id, [{ fileId: fixture.fileIds.get("src/legacy.ts")!, outcome: "unsupported", reason: "unsupported_language" }], { pool: db() })).toMatchObject({ kind: "ok", value: { filesProcessed: 1, filesAnalyzed: 0, filesSkipped: 1 } });
    const coverage = { complete: false, totalFiles: 1, analyzedFiles: 0, skippedFileCount: 1, skippedFiles: [{ path: "src/legacy.ts", reason: "unsupported_language" }], skippedPathSamplesTruncated: false, processedReferenceCount: 0, skippedReferenceCount: 0, incompleteReasons: ["unsupported_language"] };
    expect(await completeAnalysisRun(created.value.run.id, coverage, { pool: db() })).toMatchObject({ kind: "ok", value: { status: "partial", filesSkipped: 1 } });
  });

  it("does not permit analysis of an active indexing job or publish a failed run", async () => {
    const repositoryId = randomUUID(); const suffix = repositoryId.replaceAll("-", "").slice(0, 12);
    const owner = `analysis-${suffix}`; const name = `active-${suffix}`;
    await db().query("INSERT INTO repositories (id, github_repo_id, owner, name, canonical_full_name) VALUES ($1,$2,$3,$4,$5)", [repositoryId, `${Date.now()}${Math.floor(Math.random() * 1000)}`, owner, name, `${owner}/${name}`]);
    repositoryIds.push(repositoryId);
    const activeId = randomUUID();
    await db().query("INSERT INTO indexing_jobs (id,repository_id,status) VALUES ($1,$2,'running')", [activeId, repositoryId]);
    expect(await createAnalysisRun({ repositoryId, snapshotId: activeId, pipelineVersion: "m6.2", parserVersion: "5.9.3", filesTotal: 0 }, { pool: db() })).toEqual({ kind: "snapshot_unavailable" });

    const completedSnapshot = await fixtureSnapshot(["src/main.ts"]);
    const failedRun = await createAnalysisRun({ repositoryId: completedSnapshot.repositoryId, snapshotId: completedSnapshot.snapshotId, pipelineVersion: "m6.2", parserVersion: "failure-case", filesTotal: 1 }, { pool: db() });
    if (failedRun.kind !== "ok") throw new Error("Expected failure-case analysis run.");
    await startAnalysisRun(failedRun.value.run.id, { pool: db() });
    await persistAnalysisBatch(failedRun.value.run.id, [{ fileId: completedSnapshot.fileIds.get("src/main.ts")!, outcome: "parsed", analysis: summary(false, false), references: [] }], { pool: db() });
    expect(await failAnalysisRun(failedRun.value.run.id, "analysis_timeout", { pool: db() })).toEqual({ kind: "ok", value: null });
    const retained = await db().query("SELECT id FROM analysis_file_results WHERE run_id = $1", [failedRun.value.run.id]);
    expect(retained.rowCount).toBe(1);
    expect(await getPublishedAnalysisRun(completedSnapshot.snapshotId, "m6.2", "failure-case", { pool: db() })).toEqual({ kind: "ok", value: null });
  });
});
