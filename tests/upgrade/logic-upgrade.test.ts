import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { getPool } from "../../src/lib/db/pool";
import { createIndexingWorker } from "../../src/lib/indexing/worker";
import { GET as status } from "../../src/app/api/repositories/[repositoryId]/logic/route";
import { GET as functions } from "../../src/app/api/repositories/[repositoryId]/logic/functions/route";
import { GET as graph } from "../../src/app/api/repositories/[repositoryId]/logic/functions/[functionKey]/route";
import { GET as spring } from "../../src/app/api/repositories/[repositoryId]/logic/spring/route";
import { GET as symbols } from "../../src/app/api/repositories/[repositoryId]/symbols/route";
import { GET as fileContent } from "../../src/app/api/repositories/[repositoryId]/files/[fileId]/route";

const database = "repocompass_upgrade_test";
const ownerRole = "repocompass_upgrade_owner";
const runtimeRole = "repocompass_upgrade_runtime";
const oldTables = ["repositories", "indexing_jobs", "repository_files", "analysis_runs", "analysis_file_results",
  "analysis_symbols", "analysis_references", "admission_events"];
const newTables = ["logic_runs", "logic_file_results", "logic_functions"];
const sequence = "admission_events_id_seq";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function dedicatedUrl(value: string | undefined, role: string): URL {
  if (!value) throw new Error("Explicit disposable upgrade database URLs are required.");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid disposable upgrade URL."); }
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== `/${database}` ||
    url.username !== role || !url.password || url.search || url.hash) throw new Error("Unexpected disposable upgrade target.");
  return url;
}

async function verifyRole(pool: Pool, role: string) {
  // Docker's published loopback port forwards to the service container's own
  // address. CI supplies the exact inspected service address; locally only
  // a loopback server is accepted. Client URLs always remain loopback-only.
  const serverAddress = process.env.GITHUB_ACTIONS === "true" ? process.env.REPOCOMPASS_UPGRADE_SERVER_ADDRESS : "127.0.0.1";
  if (!serverAddress || isIP(serverAddress) !== 4) throw new Error("Missing or invalid disposable server identity.");
  const identity = (await pool.query(`SELECT current_database() AS database, current_user AS role,
    current_setting('server_version') AS version, host(inet_server_addr()) AS host,
    NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid) AS restricted
    FROM pg_roles WHERE rolname=current_user`)).rows[0];
  expect(identity).toMatchObject({ database, role, host: serverAddress, restricted: true });
  return identity.version as string;
}

async function applyMigration(pool: Pool, name: string) {
  const sql = await readFile(new URL(`../../db/migrations/${name}`, import.meta.url), "utf8");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
  console.log(`Upgrade rehearsal applied ${name} transactionally`);
}

// Fingerprint the original relations, columns/defaults, constraints, indexes,
// triggers, ACLs and sequence metadata. New FK enforcement triggers on existing
// referenced tables are expected; they are checked separately below.
async function fingerprint(pool: Pool) {
  const schema = (await pool.query(`WITH existing AS (
    SELECT c.oid,c.relname,c.relkind,c.relowner,c.relacl,c.reloptions,c.relpersistence
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY($1::text[])
  ) SELECT jsonb_build_object(
    'namespace', (SELECT to_jsonb(n) FROM pg_namespace n WHERE n.nspname='public'),
    'relations', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.relname) FROM existing e),
    'columns', (SELECT jsonb_agg(jsonb_build_object('relation',e.relname,'attribute',to_jsonb(a),'default',pg_get_expr(d.adbin,d.adrelid)) ORDER BY e.relname,a.attnum)
      FROM existing e JOIN pg_attribute a ON a.attrelid=e.oid AND a.attnum>0 LEFT JOIN pg_attrdef d ON d.adrelid=e.oid AND d.adnum=a.attnum),
    'constraints', (SELECT jsonb_agg(jsonb_build_object('relation',e.relname,'oid',c.oid,'name',c.conname,'definition',pg_get_constraintdef(c.oid),'validated',c.convalidated) ORDER BY e.relname,c.conname)
      FROM existing e JOIN pg_constraint c ON c.conrelid=e.oid),
    'indexes', (SELECT jsonb_agg(jsonb_build_object('relation',e.relname,'oid',i.indexrelid,'definition',pg_get_indexdef(i.indexrelid),'valid',i.indisvalid,'ready',i.indisready) ORDER BY e.relname,i.indexrelid)
      FROM existing e JOIN pg_index i ON i.indrelid=e.oid),
    'triggers', (SELECT jsonb_agg(jsonb_build_object('relation',e.relname,'oid',t.oid,'definition',pg_get_triggerdef(t.oid),'enabled',t.tgenabled) ORDER BY e.relname,t.oid)
      FROM existing e JOIN pg_trigger t ON t.tgrelid=e.oid LEFT JOIN pg_constraint c ON c.oid=t.tgconstraint
      WHERE NOT t.tgisinternal OR c.conrelid IN (SELECT oid FROM existing)),
    'sequence', (SELECT to_jsonb(s) FROM pg_sequence s JOIN existing e ON e.oid=s.seqrelid)
  ) AS schema`, [[...oldTables, sequence]])).rows[0].schema;
  const rows: Record<string, { count: number; sha256: string }> = {};
  for (const table of oldTables) {
    const data = (await pool.query(`SELECT to_jsonb(t)::text AS value FROM public.${table} t ORDER BY id`)).rows;
    rows[table] = { count: data.length, sha256: digest(data) };
  }
  const sequenceState = (await pool.query(`SELECT last_value::text,is_called FROM public.${sequence}`)).rows[0];
  return { schemaSha256: digest(schema), rows, sequenceState };
}

async function grantV1(owner: Pool) {
  await owner.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA public TO ${runtimeRole};
    GRANT SELECT,INSERT,UPDATE ON repositories,indexing_jobs,analysis_runs TO ${runtimeRole};
    GRANT SELECT,INSERT ON repository_files,analysis_symbols,analysis_references TO ${runtimeRole};
    GRANT UPDATE(is_entry_point) ON repository_files TO ${runtimeRole};
    GRANT SELECT,INSERT,DELETE ON analysis_file_results,admission_events TO ${runtimeRole};
    GRANT USAGE ON SEQUENCE admission_events_id_seq TO ${runtimeRole}`);
}

async function grantLogic(owner: Pool) {
  await owner.query(`GRANT SELECT,INSERT ON logic_runs,logic_file_results,logic_functions TO ${runtimeRole};
    GRANT UPDATE(status,attempt_count,files_processed,functions_total,source_bytes,ast_nodes_visited,result_bytes,elapsed_ms,
      coverage_reasons,failure_code,started_at,finished_at) ON logic_runs TO ${runtimeRole};
    GRANT DELETE ON logic_file_results TO ${runtimeRole};
    GRANT SELECT ON logic_published_runs TO ${runtimeRole}`);
}

async function assertRuntimePrivileges(pool: Pool) {
  const permissions = (await pool.query(`SELECT c.relname AS table,
    has_table_privilege(c.oid,'SELECT') AS read,has_table_privilege(c.oid,'INSERT') AS insert,
    has_table_privilege(c.oid,'UPDATE') AS update,has_table_privilege(c.oid,'DELETE') AS delete,
    has_table_privilege(c.oid,'TRUNCATE') AS truncate,has_table_privilege(c.oid,'TRIGGER') AS trigger,
    has_table_privilege(c.oid,'REFERENCES') AS references,has_table_privilege(c.oid,'MAINTAIN') AS maintain,
    has_table_privilege(c.oid,'SELECT WITH GRANT OPTION') AS grant_select
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1::text[])`,
    [[...oldTables, ...newTables, "logic_published_runs"]])).rows;
  expect(permissions).toHaveLength(12);
  for (const row of permissions) {
    expect(row).toMatchObject({ read: true, insert: row.table !== "logic_published_runs",
      update: ["repositories", "indexing_jobs", "analysis_runs"].includes(row.table),
      delete: ["analysis_file_results", "admission_events", "logic_file_results"].includes(row.table), truncate: false, trigger: false,
      references: false, maintain: false, grant_select: false });
  }
  const columns = (await pool.query(`SELECT c.relname AS table,a.attname AS column,has_column_privilege(c.oid,a.attnum,'UPDATE') AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname='public' AND c.relname IN ('repository_files','logic_runs')`)).rows;
  const granted = columns.filter(row => row.allowed).map(row => `${row.table}.${row.column}`).sort();
  expect(granted).toEqual(["repository_files.is_entry_point", ...["status", "attempt_count", "files_processed", "functions_total", "source_bytes",
    "ast_nodes_visited", "result_bytes", "elapsed_ms", "coverage_reasons", "failure_code", "started_at", "finished_at"].map(c => `logic_runs.${c}`)].sort());
  expect((await pool.query(`SELECT has_database_privilege(current_database(),'CREATE') AS database_create,
    has_schema_privilege('public','CREATE') AS schema_create,has_sequence_privilege('admission_events_id_seq','USAGE') AS ledger_usage,
    (SELECT reloptions @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid='logic_published_runs'::regclass) AS invoker`)).rows[0])
    .toEqual({ database_create: false, schema_create: false, ledger_usage: true, invoker: true });
}

async function waitForPublished(pool: Pool, table: "analysis_runs" | "logic_published_runs", snapshotId: string) {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    const row = (await pool.query(`SELECT id,status FROM ${table} WHERE snapshot_id=$1 AND status IN ('succeeded','partial')`, [snapshotId])).rows[0];
    if (row) return row as { id: string; status: string };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${table} publication.`);
}

it("preserves populated V1 data and schema through 0004 and exercises all logic reads as the restricted runtime", async () => {
  const ownerUrl = dedicatedUrl(process.env.REPOCOMPASS_UPGRADE_OWNER_URL, ownerRole);
  const runtimeUrl = dedicatedUrl(process.env.REPOCOMPASS_UPGRADE_RUNTIME_URL, runtimeRole);
  expect(ownerUrl.host).toBe(runtimeUrl.host);
  const owner = new Pool({ connectionString: ownerUrl.href, max: 2, connectionTimeoutMillis: 3000 });
  let runtime: Pool | undefined;
  let stopWorker: (() => Promise<void>) | undefined;
  try {
    const version = await verifyRole(owner, ownerRole);
    // Refuse any populated or previously migrated database before issuing DDL.
    expect((await owner.query(`SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public'`)).rows[0].count).toBe(0);
    expect((await owner.query(`SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=current_database()`)).rows[0].owner).toBe(ownerRole);
    vi.stubEnv("DATABASE_URL", runtimeUrl.href);
    vi.stubEnv("REPOCOMPASS_LOGIC_PROFILE", "");
    runtime = getPool();
    expect(await verifyRole(runtime, runtimeRole)).toBe(version);
    console.log(`Disposable upgrade PostgreSQL ${version}`);

    await applyMigration(owner, "0001_create_repository_index_tables.sql");
    await applyMigration(owner, "0002_create_analysis_tables.sql");
    await applyMigration(owner, "0003_create_admission_events.sql");
    await grantV1(owner);

    const repositoryId = randomUUID(), snapshotId = randomUUID(), failedSnapshotId = randomUUID();
    const js = "import { a } from './a'; export function j(){return a();}";
    const ts = "//é😀\r\nexport function a(){return 1;} export function b(){return 2;}";
    const java = `import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.bind.annotation.GetMapping;
@RestController class Controller { @GetMapping("/sample") int sample(){return 3;} }`;
    const files = [{ id: randomUUID(), path: "app.js", extension: ".js", language: "JavaScript", source: js },
      { id: randomUUID(), path: "a.ts", extension: ".ts", language: "TypeScript", source: ts },
      { id: randomUUID(), path: "Controller.java", extension: ".java", language: "Java", source: java },
      { id: randomUUID(), path: "z.ts", extension: ".ts", language: "TypeScript", source: null }];
    await owner.query("INSERT INTO repositories(id,github_repo_id,owner,name,canonical_full_name) VALUES($1,12345,'upgrade','fixture','upgrade/fixture')", [repositoryId]);
    await owner.query(`INSERT INTO indexing_jobs(id,repository_id,status,commit_sha,files_total,files_processed,started_at,finished_at)
      VALUES($1,$2,'succeeded',$3,4,4,now(),now()),($4,$2,'failed',NULL,0,0,now(),now())`, [snapshotId, repositoryId, "b".repeat(40), failedSnapshotId]);
    for (const file of files) await owner.query(`INSERT INTO repository_files(id,indexing_job_id,path,extension,file_type,language,size_bytes,content,content_sha256)
      VALUES($1,$2,$3,$4,'source',$5,$6,$7,$8)`, [file.id, snapshotId, file.path, file.extension, file.language,
      file.source === null ? 0 : Buffer.byteLength(file.source), file.source, file.source === null ? null : createHash("sha256").update(file.source).digest("hex")]);
    await runtime.query("INSERT INTO admission_events(category,units) VALUES('submission',0),('groq',17)");

    const context = { params: Promise.resolve({ repositoryId }) };
    const request = (query: string) => new Request(`http://localhost/read?${query}`);
    expect(await (await status(request(`snapshotId=${snapshotId}`), context)).json()).toMatchObject({ error: { code: "logic_unavailable" } });
    expect((await owner.query("SELECT to_regclass('public.logic_runs') AS relation")).rows[0].relation).toBeNull();
    const disabledWorker = await createIndexingWorker(undefined, { pollIntervalMs: 25, installSignalHandlers: false }).start();
    if (disabledWorker.kind !== "started") throw new Error("Disabled worker did not start.");
    stopWorker = disabledWorker.stop;
    const analysis = await waitForPublished(owner, "analysis_runs", snapshotId);
    await stopWorker(); stopWorker = undefined;
    const symbolQuery = `snapshotId=${snapshotId}&analysisRunId=${analysis.id}&fileId=${files[1].id}`;
    const v1Symbols = await symbols(request(symbolQuery), context);
    expect(v1Symbols.status).toBe(200);
    const symbolBody = await v1Symbols.json();
    expect(symbolBody.items.length).toBeGreaterThan(0);
    const fileContext = { params: Promise.resolve({ repositoryId, fileId: files[1].id }) };
    const beforeSource = await fileContent(request(`snapshotId=${snapshotId}`), fileContext);
    expect(beforeSource.status).toBe(200);
    const sourceBody = await beforeSource.json();
    expect(sourceBody.file.content).toBe(ts);

    const before = await fingerprint(owner);
    expect(Object.values(before.rows).every(table => table.count > 0)).toBe(true);
    console.log(`V1 pre-upgrade fingerprint ${JSON.stringify(before)}`);
    await applyMigration(owner, "0004_create_logic_tables.sql");
    const after = await fingerprint(owner);
    expect(after).toEqual(before);
    console.log(`V1 post-upgrade fingerprint ${JSON.stringify(after)}`);
    const added = (await owner.query(`SELECT c.relname,c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','v','S') AND c.relname<>ALL($1::text[]) ORDER BY c.relname`, [[...oldTables, sequence]])).rows;
    expect(added).toEqual([...newTables.map(relname => ({ relname, relkind: "r" })), { relname: "logic_published_runs", relkind: "v" }].sort((a, b) => a.relname.localeCompare(b.relname)));
    const triggers = (await owner.query(`SELECT c.conname,count(*)::int AS count FROM pg_trigger t JOIN pg_constraint c ON c.oid=t.tgconstraint
      WHERE t.tgrelid IN ('indexing_jobs'::regclass,'repository_files'::regclass) AND c.conrelid IN ('logic_runs'::regclass,'logic_file_results'::regclass)
      GROUP BY c.conname ORDER BY c.conname`)).rows;
    expect(triggers).toEqual([{ conname: "logic_file_results_file_snapshot_fkey", count: 2 }, { conname: "logic_runs_snapshot_repository_fkey", count: 2 }]);
    expect((await runtime.query("SELECT has_table_privilege('logic_runs','SELECT') AS allowed")).rows[0].allowed).toBe(false);
    await grantLogic(owner);
    await assertRuntimePrivileges(runtime);
    for (const statement of ["UPDATE logic_functions SET graph=graph WHERE false",
      "UPDATE logic_runs SET snapshot_id=snapshot_id WHERE false", "UPDATE repository_files SET content=content WHERE false"]) {
      await expect(runtime.query(statement)).rejects.toMatchObject({ code: "42501" });
    }
    console.log("Restricted runtime V1/V2 effective privilege matrix passed");

    vi.stubEnv("REPOCOMPASS_LOGIC_PROFILE", "spring");
    expect(await (await status(request(`snapshotId=${snapshotId}`), context)).json()).toMatchObject({ runs: [] });
    expect((await functions(request(`snapshotId=${snapshotId}&runId=${randomUUID()}&fileId=${files[1].id}`), context)).status).toBe(404);
    const enabledWorker = await createIndexingWorker(undefined, { pollIntervalMs: 25, installSignalHandlers: false }).start();
    if (enabledWorker.kind !== "started") throw new Error("Enabled worker did not start.");
    stopWorker = enabledWorker.stop;
    const logic = await waitForPublished(owner, "logic_published_runs", snapshotId);
    await stopWorker(); stopWorker = undefined;
    expect(logic.status).toBe("partial");
    expect((await owner.query("SELECT count(*)::int AS count FROM logic_runs WHERE snapshot_id=$1", [failedSnapshotId])).rows[0].count).toBe(0);
    const statusResponse = await status(request(`snapshotId=${snapshotId}`), context);
    expect(statusResponse.status).toBe(200);
    expect(await statusResponse.json()).toMatchObject({ runs: [{ id: logic.id, status: "partial", supported: true, published: true, functionsTotal: 4, filesProcessed: 4 }] });
    const fileQuery = (id: string) => `snapshotId=${snapshotId}&runId=${logic.id}&fileId=${id}`;
    const page = await functions(request(`${fileQuery(files[1].id)}&limit=1`), context);
    expect(page.status).toBe(200);
    const first = await page.json();
    expect(first.items).toHaveLength(1);
    expect(ts.slice(first.items[0].definition.declaration.start.offset, first.items[0].definition.declaration.end.offset)).toBe("export function a(){return 1;}");
    const second = await (await functions(request(`${fileQuery(files[1].id)}&limit=1&cursor=${first.nextCursor}`), context)).json();
    expect(second.items[0].definition.name).toBe("b"); expect(second.nextCursor).toBeNull();
    for (const file of files.slice(0, 3)) {
      const list = await functions(request(fileQuery(file.id)), context);
      expect(list.status).toBe(200);
      const item = (await list.json()).items[0];
      const graphResponse = await graph(request(fileQuery(file.id)), { params: Promise.resolve({ repositoryId, functionKey: item.definition.id }) });
      expect(graphResponse.status).toBe(200);
      expect((await graphResponse.json()).function.graph.nodes.length).toBeGreaterThanOrEqual(3);
    }
    const springResponse = await spring(request(fileQuery(files[2].id)), context);
    expect(springResponse.status).toBe(200);
    expect(await springResponse.json()).toMatchObject({ evidence: { endpoints: [{ path: "/sample", httpMethod: "GET" }] } });
    expect(await (await functions(request(fileQuery(files[3].id)), context)).json()).toMatchObject({ coverage: "unsupported", reasons: ["source_unavailable"], items: [] });
    expect((await functions(request(fileQuery(files[1].id).replace(snapshotId, failedSnapshotId)), context)).status).toBe(404);
    expect((await functions(request(fileQuery(files[1].id).replace(logic.id, randomUUID())), context)).status).toBe(404);
    expect((await functions(request(`${fileQuery(files[0].id)}&cursor=${first.nextCursor}`), context)).status).toBe(400);
    expect(await (await symbols(request(symbolQuery), context)).json()).toEqual(symbolBody);
    expect(await (await fileContent(request(`snapshotId=${snapshotId}`), fileContext)).json()).toEqual(sourceBody);
    expect(await fingerprint(owner)).toEqual(before);
    console.log("Real disabled/enabled shared worker, V1 reads, JS/TS/Java CFG, Spring, pagination, isolation and partial coverage passed");
  } finally {
    try { await stopWorker?.(); } finally {
      await runtime?.end();
      await owner.end();
      vi.unstubAllEnvs();
    }
  }
});
