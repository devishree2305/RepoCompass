import { afterEach, describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { cursorFor, parseSearch } from "./params";
import { search, searchExplanationPage } from "./service";
import { explanationSourcePageSql, pageSql, sourceScopeSql, SOURCE_FILE_BYTES } from "./query";
import { sourceEvidence } from "./source-evidence";

const repo = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const snapshot = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
function url(extra = "") {
  return new URL("https://example.test/search?mode=path&q=Hello%25_&snapshotId=" + snapshot + extra);
}
const input = parseSearch(repo, url())!;
const sourceInput = { ...input, mode: "source", q: "%_" } as const;
const signal = new AbortController().signal;
function mockDb(options: { missing?: boolean; invalid?: boolean; partial?: boolean; items?: unknown[] } = {}) {
  const release = vi.fn();
  const query = vi.fn<(sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>(async (sql) => {
    if (sql.includes("commit_sha")) return { rows: options.missing ? [] : [{
      commit_sha: "0".repeat(40), coverage: options.partial ? { basis: "published_symbols", complete: false } : { basis: "indexed_files" },
    }] };
    if (sql.startsWith("WITH scope")) return { rows: [{ valid: !options.invalid, bounded: true, items: options.items ?? [] }] };
    return { rows: [] };
  });
  const client = { query, release } as unknown as PoolClient;
  return { query, release, client, connect: async () => client };
}
afterEach(() => vi.useRealTimers());

describe("stored source search", () => {
  it("validates Unicode scalar bounds and excludes analysis-run pins", () => {
    const request = url();
    request.searchParams.set("mode", "source");
    for (const q of ["𐐀", "𐐀".repeat(129), "xx\r\nyy", "xx\u2028yy", "  "]) {
      request.searchParams.set("q", q);
      expect(parseSearch(repo, request)).toBeNull();
    }
    request.searchParams.set("q", "𐐀".repeat(128));
    expect(parseSearch(repo, request)?.mode).toBe("source");
    request.searchParams.set("analysisRunId", id);
    expect(parseSearch(repo, request)).toBeNull();
  });
  it("rejects a source cursor in a different mode or filter", () => {
    const request = url();
    request.searchParams.set("mode", "source");
    request.searchParams.set("q", "%_");
    request.searchParams.set("cursor", cursorFor(sourceInput, id));
    expect(parseSearch(repo, request)?.anchor).toBe(id);
    request.searchParams.set("language", "TypeScript");
    expect(parseSearch(repo, request)).toBeNull();
    request.searchParams.delete("language");
    request.searchParams.set("mode", "path");
    expect(parseSearch(repo, request)).toBeNull();
  });
  it("uses literal, case-sensitive matching and preserves the first UTF-16 range", () => {
    const content = "\ufeffa\r\nb\rc\nd\u2028e\u2029𐐀e\u0301%_%_";
    const result = sourceEvidence(content, "%_")!;
    expect(result.location).toEqual({ startOffset: 16, endOffset: 18, startLine: 6, endLine: 6,
      startColumn: 5, endColumn: 7 });
    expect(result.snippet).toEqual({ startOffset: 12, text: "𐐀e\u0301%_%_" });
    expect(sourceEvidence("\ufeffAb", "Ab")?.location.startColumn).toBe(2);
    expect(sourceEvidence("ab", "Ab")).toBeNull();
    expect(sourceEvidence("", "Ab")).toBeNull();
  });
  it("clips context without splitting Unicode scalars or clipping the match", () => {
    const query = "𐐀".repeat(128);
    const content = "other\n" + "😀".repeat(80) + query + "🦀".repeat(80) + "\r\nother";
    const { location, snippet } = sourceEvidence(content, query)!;
    expect([...snippet.text]).toHaveLength(160);
    expect(snippet.text).not.toMatch(/\p{Cs}/u);
    expect(snippet.text.slice(location.startOffset - snippet.startOffset, location.endOffset - snippet.startOffset)).toBe(query);
  });
  it.each(["snapshot", "page", "mismatch"] as const)("fails closed on a %s guard violation", async issue => {
    const db = mockDb();
    db.query.mockImplementation(async sql => {
      if (sql === sourceScopeSql) return { rows: [{ bounded: issue !== "snapshot", coverage: { indexedFiles: 1 } }] };
      if (sql === pageSql("source")) return { rows: [{ bounded: true, valid: true,
        items: [{ fileId: id, content: issue === "page" ? "%_" + "x".repeat(SOURCE_FILE_BYTES) : "absent" }] }] };
      return { rows: [] };
    });
    expect((await search(sourceInput, signal, db.connect)).status).toBe(503);
    if (issue === "snapshot") expect(db.query.mock.calls.some(([sql]) => sql === pageSql("source"))).toBe(false);
    else expect(db.query).toHaveBeenCalledWith("ROLLBACK");
    expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("returns only evidence text and uses SQL lookahead for the continuation", async () => {
    const db = mockDb();
    const coverage = { basis: "stored_text", indexedFiles: 3, storedTextFiles: 2, storedTextBytes: 21 };
    db.query.mockImplementation(async sql => {
      if (sql === sourceScopeSql) return { rows: [{ bounded: true, coverage }] };
      if (sql === pageSql("source")) return { rows: [{ bounded: true, valid: true, hasMore: true,
        items: [{ fileId: id, path: "src/a.ts", content: "%_\nother line" }] }] };
      return { rows: [] };
    });
    const response = await search(sourceInput, signal, db.connect);
    expect(response.status).toBe(200);
    const page = await response.json();
    expect(page).toMatchObject({ coverage, analysisRunId: null, nextCursor: cursorFor(sourceInput, id),
      items: [{ fileId: id, snippet: { text: "%_", startOffset: 0 } }] });
    expect(page.items[0]).not.toHaveProperty("content");
    expect(db.query.mock.calls.at(-1)?.[0]).toBe("COMMIT");
  });

  it("ranks implementation before documentation and explicit test paths only for explanations", async () => {
    const db = mockDb();
    const query = { ...sourceInput, limit: 5 };
    const fixture = [
      "README.md",
      "db/config.json",
      "src/__tests__/fixture.ts",
      "src/a.spec.ts",
      "src/contest.ts",
      "src/lib/db/integration-test-database.ts",
      "src/lib/db/pool.ts",
      "src/module.test.ts",
    ].map(path => ({ fileId: id, path, content: "match %_", fileType: path.endsWith(".ts") ? "source" : "documentation" }));
    const pathPenalty = explanationSourcePageSql.match(/~\* '([^']+)'/)?.[1];
    expect(pathPenalty).toBeTruthy();
    const testPath = new RegExp(pathPenalty!, "i");
    for (const path of ["src/__tests__/fixture.ts", "src/a.spec.ts", "src/module.test.ts",
      "src/lib/db/integration-test-database.ts", "src/mocks/stub.ts"]) expect(path).toMatch(testPath);
    for (const path of ["src/contest.ts", "src/lib/db/pool.ts", "src/latest.ts"]) expect(path).not.toMatch(testPath);
    expect(explanationSourcePageSql).toContain("THEN 2\n      WHEN f.file_type='source' THEN 0 ELSE 1");
    expect(explanationSourcePageSql).toContain('ORDER BY implementation_rank,path COLLATE "C",id LIMIT $8::integer');
    expect(explanationSourcePageSql).toContain('ORDER BY e.implementation_rank,e.path COLLATE "C",e.id');
    expect(explanationSourcePageSql).toContain('strpos(f.content COLLATE "C",$4::text)>0');
    expect(explanationSourcePageSql).not.toContain("anchor AS");

    const publicSql = pageSql("source");
    expect(publicSql).toContain('ORDER BY path COLLATE "C",id LIMIT $8::integer');
    expect(publicSql).toContain("anchor AS");
    expect(publicSql).not.toContain("implementation_rank");
    db.query.mockImplementation(async sql => {
      if (sql === sourceScopeSql) return { rows: [{ bounded: true, coverage: { indexedFiles: fixture.length } }] };
      if (sql === explanationSourcePageSql || sql === publicSql) {
        const rank = (item: typeof fixture[number]) => testPath.test(item.path) ? 2 : item.fileType === "source" ? 0 : 1;
        const ordered = fixture.slice().sort((a, b) =>
          (sql === explanationSourcePageSql ? rank(a) - rank(b) : 0) || (a.path < b.path ? -1 : 1));
        return { rows: [{ bounded: true, valid: true, hasMore: true, items: ordered.slice(0, 5) }] };
      }
      return { rows: [] };
    });
    const explanations = await searchExplanationPage(query, signal, db.connect);
    const publicPage = await search(query, signal, db.connect);
    expect(explanations.status).toBe(200);
    expect(publicPage.status).toBe(200);
    const internalResult = await explanations.json();
    const publicResult = await publicPage.json();
    expect(internalResult.items.map((item: { path: string }) => item.path)).toEqual([
      "src/contest.ts", "src/lib/db/pool.ts", "README.md", "db/config.json", "src/__tests__/fixture.ts",
    ]);
    expect(publicResult.items[0].path).toBe("README.md");
    expect(internalResult.nextCursor).toBe("more");
    expect(publicResult.nextCursor).toBe(cursorFor(query, id));
    expect(db.query).toHaveBeenCalledWith(explanationSourcePageSql, [
      repo, snapshot, null, "%_", null, null, null, 6,
    ]);
  });

  it("rejects private continuation and oversized pages before checkout", async () => {
    const connect = vi.fn();
    expect((await searchExplanationPage({ ...sourceInput, anchor: id, limit: 5 }, signal, connect)).status).toBe(400);
    expect((await searchExplanationPage({ ...sourceInput, limit: 6 }, signal, connect)).status).toBe(400);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("search inputs and scoped cursors", () => {
  it.each(["&mode=symbol", "&limit=21", "&limit=01", "&analysisRunId="+id, "&directory=../src",
    "&directory=a//b", "&language=", "&unexpected=1", "&cursor=", "&cursor=AA==", "&cursor="+ "A".repeat(1025),
    "&language=%FF", "&language="+ "a".repeat(8192)])("rejects invalid parameter %s", extra => {
    expect(parseSearch(repo, url(extra))).toBeNull();
  });
  it("validates query scalars and required pins", () => {
    for (const q of ["", " ", "x\n", "𐐀".repeat(129)]) {
      const u = url(); u.searchParams.set("q", q); expect(parseSearch(repo, u)).toBeNull();
    }
    const u = url(); u.searchParams.set("mode","symbol"); expect(parseSearch(repo,u)).toBeNull();
    u.searchParams.set("analysisRunId",id); expect(parseSearch(repo,u)?.analysisRunId).toBe(id);
    expect(parseSearch("bad",u)).toBeNull();
  });
  it("preserves literal input and binds a compact anchor to every scope parameter", () => {
    expect(input.q).toBe("Hello%_");
    const u = url("&directory="+encodeURIComponent("界".repeat(500)));
    const scoped = parseSearch(repo,u)!;
    const c = cursorFor(scoped,id);
    u.searchParams.set("cursor",c);
    expect(c.length).toBeLessThan(1024);
    expect(parseSearch(repo,u)?.anchor).toBe(id);
    for (const [key,value] of [["limit","2"],["directory","src"],["language","TS"],["snapshotId",repo],["q","hello"]]) {
      const other = new URL(u); other.searchParams.set(key,value); expect(parseSearch(repo,other)).toBeNull();
    }
    expect(parseSearch(id,u)).toBeNull();
    const data = JSON.parse(Buffer.from(c,"base64url").toString()); data[1]=repo;
    u.searchParams.set("cursor",Buffer.from(JSON.stringify(data)).toString("base64url"));
    expect(parseSearch(repo,u)).toBeNull();
  });
});

describe("bounded search execution", () => {
  it("keeps path ranking and the seek tuple aligned", () => {
    const sql=pageSql("path");
    expect(sql).toContain("j.status='succeeded'");
    expect(sql).toContain("f.indexing_job_id=j.id");
    expect(sql).toContain("translate(");
    expect(sql).not.toMatch(/\bI?LIKE\b/i);
    expect(sql).toContain('($6::text IS NULL OR starts_with(path COLLATE "C",$6');
    expect(sql.match(/tier,path COLLATE "C",pos,id/g)).toHaveLength(4);
  });
  it("bounds the published run before filtering and projects JSON only after paging symbol matches", () => {
    const sql = pageSql("symbol");
    const [selection, projection] = sql.split("SELECT bounded,");
    expect(selection).toContain("repo.id=$1::uuid AND j.id=$2::uuid AND j.status='succeeded'");
    expect(selection).toContain("r.repository_id=j.repository_id AND r.snapshot_id=j.id");
    expect(selection).toContain("r.id=$3::uuid AND r.status IN ('partial','succeeded')");
    expect(selection).toContain("s.run_id=$3::uuid AND s.snapshot_id=$2::uuid AND EXISTS (SELECT FROM scope)");
    const budget = selection.split("budget AS MATERIALIZED")[1].split("scored AS")[0];
    expect(budget).toContain("count(*)<=20000");
    expect(budget).toContain("SELECT 1 FROM analysis_symbols");
    expect(budget).toContain("LIMIT 20001");
    expect(budget).not.toMatch(/\b(?:name|translate|strpos)\b/);
    expect(selection).toContain("AND (SELECT bounded FROM budget) AND EXISTS (SELECT FROM scope)");
    expect(selection.match(/strpos\(/g)).toHaveLength(1);
    expect(selection).toContain("WHEN h.match_at=1 AND h.name_length=char_length($4::text) THEN 1");
    expect(selection).toContain("WHEN h.match_at=1 THEN 3 ELSE 5");
    expect(selection).toContain('f.language COLLATE "C"=$5');
    expect(selection).toContain('starts_with(f.path COLLATE "C",$6');
    expect(selection).toContain("ranked AS NOT MATERIALIZED");
    expect(selection).toContain("SELECT * FROM ranked WHERE $7::uuid IS NULL");
    expect(selection).not.toContain("anchor AS");
    expect(selection).not.toContain("jsonb_build_object");
    expect(projection).toContain('ORDER BY p.tier,p.path COLLATE "C",p.pos,p.id');
    expect(projection).toContain("FROM page p JOIN analysis_symbols s ON s.id=p.id AND s.run_id=$3::uuid");
    expect(projection).toContain("AND s.snapshot_id=$2::uuid AND s.file_id=p.file_id");
    expect(projection).toContain("f.indexing_job_id=$2::uuid");
  });
  it("resolves the continuation anchor from the same filtered, ranked stream", () => {
    const sql = pageSql("symbol", true);
    expect(sql).toContain("ranked AS MATERIALIZED");
    expect(sql).toContain("anchor AS (SELECT * FROM ranked WHERE id=$7::uuid)");
    expect(sql).toContain("EXISTS(SELECT FROM anchor)");
    expect(sql.match(/tier,path COLLATE "C",pos,id/g)).toHaveLength(3);
  });
  it("uses the anchor-free statement on broad first pages and the seek statement on continuation", async () => {
    const db = mockDb();
    const symbol = { ...input, mode: "symbol", analysisRunId: id, q: "needle" } as const;
    expect((await search(symbol, signal, db.connect)).status).toBe(200);
    expect((await search({ ...symbol, anchor: id }, signal, db.connect)).status).toBe(200);
    expect(db.query.mock.calls.map(([sql]) => sql)).toContain(pageSql("symbol"));
    expect(db.query.mock.calls.map(([sql]) => sql)).toContain(pageSql("symbol", true));
  });
  it("returns empty path hits without analysis and commits read-only on the same client", async () => {
    const db=mockDb(); const res=await search(input,signal,db.connect);
    expect(await res.json()).toMatchObject({analysisRunId:null,coverage:{basis:"indexed_files"},items:[],nextCursor:null});
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(db.query.mock.calls[0][0]).toContain("REPEATABLE READ READ ONLY");
    expect(db.query.mock.calls.at(-1)?.[0]).toBe("COMMIT"); expect(db.release).toHaveBeenCalledWith(false);
  });
  it("rejects inaccessible scope and stale cursor", async () => {
    expect((await search(input,signal,mockDb({missing:true}).connect)).status).toBe(404);
    expect((await search({...input,anchor:id},signal,mockDb({invalid:true}).connect)).status).toBe(400);
  });
  it("preserves partial coverage and paginates at a whole item before the byte budget",async()=>{
    const items=Array.from({length:20},()=>({symbolId:id,path:"界".repeat(2500)}));
    const r=await search({...input,mode:"symbol",analysisRunId:id,limit:20},signal,mockDb({items,partial:true}).connect);
    const text=await r.text();expect(Buffer.byteLength(text)).toBeLessThanOrEqual(128*1024);
    const body=JSON.parse(text);expect(body.items.length).toBeLessThan(20);expect(body.nextCursor).toBeTruthy();expect(body.coverage.complete).toBe(false);
  });
  it.each([false,true])("rolls back and evicts only if rollback fails: %s",async fail=>{
    const db=mockDb(); db.query.mockImplementation(async sql=>{
      if(sql.startsWith("SELECT j") || (fail && sql==="ROLLBACK"))throw Error("private details");return {rows:[]};
    });
    const r=await search(input,signal,db.connect);
    expect(r.status).toBe(503);expect(await r.text()).not.toContain("private");expect(db.query).toHaveBeenCalledWith("ROLLBACK");expect(db.release).toHaveBeenCalledWith(fail);
  });
  it("holds both slots through deadline and releases late checkouts unused",async()=>{
    vi.useFakeTimers();
    const db=mockDb();let done!: (client:PoolClient)=>void;
    const pending=new Promise<PoolClient>(resolve=>{done=resolve;});
    const runs=[search(input,signal,()=>pending),searchExplanationPage({...input,limit:5},signal,()=>pending)];
    await vi.advanceTimersByTimeAsync(2001);
    expect((await Promise.all(runs)).map(r=>r.status)).toEqual([503,503]);
    expect((await search(input,signal,db.connect)).status).toBe(429);
    done(db.client);await vi.advanceTimersByTimeAsync(0);expect(db.release).toHaveBeenCalledTimes(2);
    expect(db.query).not.toHaveBeenCalled();expect((await search(input,signal,db.connect)).status).toBe(200);
  });
  it("returns a safe failure on checkout rejection",async()=>{
    expect((await search(input,signal,async()=>{throw Error("secret");})).status).toBe(503);
  });
  it("does not check out a client when already aborted", async () => {
    const controller = new AbortController(); controller.abort();
    const connect = vi.fn();
    expect((await search(input, controller.signal, connect)).status).toBe(503);
    expect(connect).not.toHaveBeenCalled();
  });
  it("evicts a stuck BEGIN once and never issues later queries", async () => {
    vi.useFakeTimers();
    const db = mockDb(); let finish!: () => void;
    db.query.mockImplementation(sql => sql.startsWith("BEGIN") ? new Promise(resolve => { finish = () => resolve({rows: []}); }) : Promise.resolve({rows: []}));
    const response = search(input, signal, db.connect);
    await vi.advanceTimersByTimeAsync(2300);
    expect((await response).status).toBe(503);
    expect(db.release).toHaveBeenCalledTimes(1);
    expect(db.release).toHaveBeenCalledWith(true);
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("sanitizes COMMIT and release failures", async () => {
    const db = mockDb();
    db.query.mockImplementation(async sql => {
      if (sql === "COMMIT") throw new Error("private");
      if (sql.includes("commit_sha")) return {rows:[{commit_sha:"0".repeat(40),coverage:{basis:"indexed_files"}}]};
      return {rows:[{bounded:true,valid:true,items:[]}]};
    });
    db.release.mockImplementation(() => { throw new Error("private release"); });
    expect((await search(input,signal,db.connect)).status).toBe(503);
    expect(db.release).toHaveBeenCalledTimes(1);
    expect(db.release).toHaveBeenCalledWith(true);
  });
  it("does not issue a data query when timeout setup exhausts the budget", async () => {
    vi.useFakeTimers();
    const db = mockDb(); let finish!: () => void;
    db.query.mockImplementation(sql => sql.includes("set_config") ? new Promise(resolve => { finish = () => resolve({rows: []}); }) : Promise.resolve({rows: []}));
    const response = search(input, signal, db.connect);
    await vi.advanceTimersByTimeAsync(1900);
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect((await response).status).toBe(503);
    expect(db.query.mock.calls.map(call => call[0])).toEqual([expect.stringContaining("BEGIN"), expect.stringContaining("set_config"), "ROLLBACK"]);
    expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("evicts a client if rollback hangs", async () => {
    vi.useFakeTimers();
    const db = mockDb();
    db.query.mockImplementation(async sql => {
      if (sql === "ROLLBACK") return new Promise(() => {});
      if (sql.includes("commit_sha")) throw new Error("private");
      return {rows: []};
    });
    const response = search(input,signal,db.connect);
    await vi.advanceTimersByTimeAsync(2300);
    expect((await response).status).toBe(503);
    expect(db.release).toHaveBeenCalledTimes(1);
    expect(db.release).toHaveBeenCalledWith(true);
  });
  it("stops after abort during an active query and releases exactly once", async () => {
    vi.useFakeTimers();
    const db = mockDb(); const controller = new AbortController();
    let finish!: () => void;
    db.query.mockImplementation(sql => sql.includes("commit_sha") ? new Promise(resolve => { finish = () => resolve({rows: []}); }) : Promise.resolve({rows: []}));
    const response = search(input,controller.signal,db.connect);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect((await response).status).toBe(503);
    await vi.advanceTimersByTimeAsync(2300);
    expect(db.release).toHaveBeenCalledTimes(1);
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect(db.release).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls.some(call => call[0] === "COMMIT")).toBe(false);
    expect((await search(input,signal,mockDb().connect)).status).toBe(200);
  });
  it.each(["path", "symbol"] as const)("rejects an over-budget %s candidate set", async mode => {
    const db = mockDb();
    db.query.mockImplementation(async sql => {
      if (sql.includes("commit_sha")) return {rows:[{commit_sha:"0".repeat(40),coverage:{basis:"indexed_files"}}]};
      if (sql.startsWith("WITH scope")) return {rows:[{bounded:false,valid:true,items:[]}]};
      return {rows:[]};
    });
    expect((await search({ ...input, mode, analysisRunId: mode === "symbol" ? id : null },signal,db.connect)).status).toBe(503);
    expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("accepts ordinary timeout setup latency within the overall budget", async () => {
    vi.useFakeTimers();
    const db = mockDb();
    const original = db.query.getMockImplementation()!;
    db.query.mockImplementation(async sql => {
      if (sql.includes("set_config")) await new Promise(resolve => setTimeout(resolve, 30));
      return original(sql);
    });
    const response = search(input,signal,db.connect);
    await vi.advanceTimersByTimeAsync(100);
    expect((await response).status).toBe(200);
    expect(db.release).toHaveBeenCalledTimes(1);
  });
});
