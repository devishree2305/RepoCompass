import { afterEach, describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { cursorFor, parseSearch } from "./params";
import { search } from "./service";
import { pageSql } from "./query";

const repo = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const snapshot = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
function url(extra = "") {
  return new URL("https://example.test/search?mode=path&q=Hello%25_&snapshotId=" + snapshot + extra);
}
const input = parseSearch(repo, url())!;
const signal = new AbortController().signal;
function mockDb(options: { missing?: boolean; invalid?: boolean; partial?: boolean; items?: unknown[] } = {}) {
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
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
  it.each(["path","symbol"] as const)("uses literal scoped ranking and identical seek tuple for %s", mode => {
    const sql=pageSql(mode);
    expect(sql).toContain("j.status='succeeded'");
    expect(sql).toContain("f.indexing_job_id=j.id");
    expect(sql).toContain("translate(");
    expect(sql).not.toMatch(/\bI?LIKE\b/i);
    expect(sql).toContain('($6::text IS NULL OR starts_with(path COLLATE "C",$6');
    expect(sql.match(/tier,path COLLATE "C",pos,id/g)).toHaveLength(4);
    if(mode==="symbol") expect(sql).toContain("s.run_id=r.id AND s.snapshot_id=j.id AND s.file_id=f.id");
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
    const runs=[search(input,signal,()=>pending),search(input,signal,()=>pending)];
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
  it("rejects an over-budget candidate set", async () => {
    const db = mockDb();
    db.query.mockImplementation(async sql => {
      if (sql.includes("commit_sha")) return {rows:[{commit_sha:"0".repeat(40),coverage:{basis:"indexed_files"}}]};
      if (sql.startsWith("WITH scope")) return {rows:[{bounded:false,valid:true,items:[]}]};
      return {rows:[]};
    });
    expect((await search(input,signal,db.connect)).status).toBe(503);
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
