import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  completeAnalysisRun, createAnalysisRun, failAnalysisRun, persistAnalysisBatch, startAnalysisRun,
  type AnalysisFileInput,
} from "../../../src/lib/analysis/persistence";
import parserCore from "../../../src/lib/analysis/typescript-parser-core.cjs";
import { assertDedicatedIntegrationDatabaseUrl } from "../../../src/lib/db/integration-test-database";
import type { ExplanationRequest } from "../../../src/lib/explanations/contracts";
import type { ProviderInput } from "../../../src/lib/explanations/provider";
import {
  readExplanationFile, readExplanationReferences, readExplanationScope, withExplanationRead,
} from "../../../src/lib/explanations/reads";
import { retrieveEvidence } from "../../../src/lib/explanations/retrieval";
import { createExplanationHandler } from "../../../src/lib/explanations/service";
import { classifyRepositoryFile } from "../../../src/lib/indexing/file-selection";
import { parseSearch, type Search } from "../../../src/lib/search/params";
import { search, searchExplanationPage } from "../../../src/lib/search/service";

const connectionString = assertDedicatedIntegrationDatabaseUrl(process.env.REPOCOMPASS_TEST_DATABASE_URL);
let pool: Pool | undefined;
const repositoryIds: string[] = [];

function db(): Pool {
  if (!pool) throw new Error("Search and Explain integration database setup did not complete.");
  return pool;
}
const connect = () => db().connect();

beforeAll(async () => {
  pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 3_000 });
  const result = await db().query<{ dedicated: boolean; migrated: boolean }>(
    `SELECT current_database() = 'repocompass_test' AS dedicated,
       to_regclass('public.repository_files') IS NOT NULL
       AND to_regclass('public.analysis_symbols') IS NOT NULL
       AND to_regclass('public.analysis_references') IS NOT NULL AS migrated`,
  );
  if (!result.rows[0]?.dedicated || !result.rows[0]?.migrated) {
    throw new Error("Search and Explain integration coverage requires the existing migrated repocompass_test database.");
  }
});
afterEach(async () => {
  if (!repositoryIds.length) return;
  await db().query("DELETE FROM repositories WHERE id = ANY($1::uuid[])", [repositoryIds]);
  repositoryIds.length = 0;
});
afterAll(async () => { await pool?.end(); });

async function fixtureRepository() {
  const id = randomUUID();
  const name = "evidence-" + id;
  const githubId = BigInt("0x1" + randomBytes(7).toString("hex")).toString();
  await db().query(
    "INSERT INTO repositories (id, github_repo_id, owner, name, canonical_full_name) VALUES ($1,$2,'integration',$3,$4)",
    [id, githubId, name, "integration/" + name],
  );
  repositoryIds.push(id);
  return id;
}

async function fixtureSnapshot(
  repositoryId: string, contentByPath: Record<string, string>, status: "succeeded" | "failed" = "succeeded",
) {
  const snapshotId = randomUUID();
  const commitSha = createHash("sha1").update(snapshotId).digest("hex");
  const entries = Object.entries(contentByPath);
  await db().query(
    `INSERT INTO indexing_jobs
      (id,repository_id,status,commit_sha,files_total,files_processed,started_at,finished_at)
      VALUES ($1,$2,$3,$4,$5,$5,now(),now())`,
    [snapshotId, repositoryId, status, commitSha, entries.length],
  );
  const fileIds = new Map<string, string>();
  for (const [path, content] of entries) {
    const id = randomUUID();
    const { extension, fileType, language } = classifyRepositoryFile(path);
    await db().query(
      `INSERT INTO repository_files
        (id,indexing_job_id,path,extension,file_type,language,size_bytes,content,content_sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, snapshotId, path, extension, fileType, language, Buffer.byteLength(content), content,
        createHash("sha256").update(content).digest("hex")],
    );
    fileIds.set(path, id);
  }
  return { snapshotId, commitSha, fileIds };
}

function getSearch(input: ExplanationRequest, mode: Search["mode"], q: string, limit = 5): Search {
  const url = new URL("http://localhost/search");
  url.search = new URLSearchParams({ snapshotId: input.snapshotId, mode, q, limit: String(limit) }).toString();
  if (mode === "symbol" && input.analysisRunId) url.searchParams.set("analysisRunId", input.analysisRunId);
  const query = parseSearch(input.repositoryId, url);
  if (!query) throw new Error("Invalid Search integration fixture.");
  return query;
}

const retrieve = (input: ExplanationRequest, signal = new AbortController().signal) => retrieveEvidence(input, signal, {
  search: (query, abort) => searchExplanationPage(query, abort, connect),
  scope: (query, abort) => readExplanationScope(query, abort, connect),
  file: (scope, id, abort) => readExplanationFile(scope, id, abort, connect),
  references: (scope, id, offset, abort) => readExplanationReferences(scope, id, offset, abort, connect),
}, 768);

describe("Search and Explain PostgreSQL integration", () => {
  it("ranks a persisted implementation passage ahead of documentation and validates exact citations with a mocked provider", async () => {
    const repositoryId = await fixtureRepository();
    const path = "src/db/pool.ts";
    const content = [
      "export function getPool() {",
      "  // Use this helper to connect to PostgreSQL.",
      "  const connectionString = process.env.DATABASE_URL;",
      "  return new Pool({ connectionString, max: 5 });",
      "}",
    ].join("\r\n");
    const decoys = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [
      `docs/setup-${i}.md`, "To connect to PostgreSQL locally, look up the setup instructions.\n",
    ]));
    const { snapshotId, commitSha, fileIds } = await fixtureSnapshot(repositoryId, { ...decoys, [path]: content });
    const poolId = fileIds.get(path)!;
    const input = { repositoryId, snapshotId, analysisRunId: null, question: "How does this repository connect to PostgreSQL?" };
    const query = getSearch(input, "source", "PostgreSQL");
    const signal = new AbortController().signal;
    const publicPage = await search(query, signal, connect);
    expect(publicPage.status).toBe(200);
    expect((await publicPage.json()).items.map((item: { path: string }) => item.path)).toEqual(Object.keys(decoys).slice(0, 5));
    const internalPage = await searchExplanationPage(query, signal, connect);
    expect(internalPage.status).toBe(200);
    expect(await internalPage.json()).toMatchObject({ items: [{ path }, ...Object.keys(decoys).slice(0, 4).map(path => ({ path }))] });

    const generate = vi.fn(async ({ context }: ProviderInput) => {
      const payload = JSON.parse(context) as { evidence: { id: string; text: string }[] };
      const entry = payload.evidence.find(({ text }) =>
        text.includes("process.env.DATABASE_URL") && text.includes("new Pool("));
      return entry
        ? JSON.stringify({ status: "answered", sections: [{ text: "The source constructs a pool from its configuration.", evidenceIds: [entry.id] }] })
        : JSON.stringify({ status: "insufficient_evidence", sections: [] });
    });
    const handle = createExplanationHandler({ retrieve, provider: { kind: "live", generate } });
    for (const requestInput of [
      input,
      { ...input, question: "What are the responsibilities of the selected file?", focusFileId: poolId },
    ]) {
      const res = await handle(new Request("http://localhost/explanations", {
        method: "POST", headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ snapshotId, analysisRunId: null, question: requestInput.question,
          focusFileId: "focusFileId" in requestInput ? requestInput.focusFileId : undefined, groqConsent: true }),
      }), repositoryId);
      expect(res.status).toBe(200);
      const result = await res.json();
      expect(result).toMatchObject({
        status: "answered", scope: { repositoryId, snapshotId, commitSha, analysisRunId: null },
        citations: [{ fileId: poolId, path, analysisRunId: null }],
      });
      const [{ excerpt, range }] = result.citations;
      expect(excerpt).toBe(content.slice(range.startOffset, range.endOffset));
    }
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("pins Search and Explain to a successful snapshot and an explicitly published analysis run", async () => {
    const repositoryId = await fixtureRepository();
    const otherRepositoryId = await fixtureRepository();
    const path = "src/main.ts";
    const targetPath = "src/config.ts";
    const content = [
      'import { config } from "./config";',
      "// The configuration describes this fixture.",
      "// Keep the import and declaration in distinct excerpt windows.",
      "",
      "",
      "",
      "export function launchDashboard() { return config; }",
      "",
    ].join("\n");
    const target = "export const config = true;\n";
    const prior = await fixtureSnapshot(repositoryId, { [path]: content, [targetPath]: target });
    const newer = await fixtureSnapshot(repositoryId, { [path]: "export const newerMarker = true;\n" });
    const failed = await fixtureSnapshot(repositoryId, { [path]: "export const failedMarker = true;\n" }, "failed");
    const foreign = await fixtureSnapshot(otherRepositoryId, { [path]: content });
    const mainId = prior.fileIds.get(path)!;
    const targetId = prior.fileIds.get(targetPath)!;
    const options = { pool: db() };
    const mainAnalysis = parserCore.parseSource(path, content);
    const [reference] = mainAnalysis.moduleReferences;
    const main: AnalysisFileInput = {
      fileId: mainId, outcome: "parsed", analysis: mainAnalysis, references: [{
        reference, targetFileId: targetId, resolution: {
          kind: reference.kind, specifier: reference.specifier, specifierTruncated: false,
          status: "internal", targetPath, range: reference.range,
        },
      }],
    };
    const config: AnalysisFileInput = {
      fileId: targetId, outcome: "parsed", analysis: parserCore.parseSource(targetPath, target), references: [],
    };
    async function run(version: string) {
      const created = await createAnalysisRun({ repositoryId, snapshotId: prior.snapshotId, filesTotal: 2,
        pipelineVersion: "explain-integration", parserVersion: version }, options);
      if (created.kind !== "ok") throw new Error("Expected a scoped integration analysis run.");
      return created.value.run.id;
    }
    const succeeded = await run("complete");
    const partial = await run("partial");
    const failedRun = await run("failed");
    const queued = await run("queued");
    const coverage = { complete: true, totalFiles: 2, analyzedFiles: 2, skippedFileCount: 0, skippedFiles: [],
      skippedPathSamplesTruncated: false, processedReferenceCount: 1, skippedReferenceCount: 0, incompleteReasons: [] };
    expect(await startAnalysisRun(succeeded, options)).toMatchObject({ kind: "ok" });
    expect(await persistAnalysisBatch(succeeded, [main, config], options)).toMatchObject({ kind: "ok" });
    expect(await completeAnalysisRun(succeeded, coverage, options)).toMatchObject({ kind: "ok", value: { status: "succeeded" } });
    expect(await startAnalysisRun(partial, options)).toMatchObject({ kind: "ok" });
    expect(await persistAnalysisBatch(partial, [
      { fileId: mainId, outcome: "skipped", reason: "analysis_file_limit" }, config,
    ], options)).toMatchObject({ kind: "ok" });
    expect(await completeAnalysisRun(partial, { ...coverage, complete: false, analyzedFiles: 1,
      skippedFileCount: 1, processedReferenceCount: 0,
      skippedFiles: [{ path, reason: "analysis_file_limit" }], incompleteReasons: ["analysis_file_limit"],
    }, options)).toMatchObject({ kind: "ok", value: { status: "partial" } });
    expect(await startAnalysisRun(failedRun, options)).toMatchObject({ kind: "ok" });
    expect(await persistAnalysisBatch(failedRun, [main, config], options)).toMatchObject({ kind: "ok" });
    expect(await failAnalysisRun(failedRun, "analysis_timeout", options)).toMatchObject({ kind: "ok" });

    const input = { repositoryId, snapshotId: prior.snapshotId, analysisRunId: succeeded, question: 'Explain "LAUNCHDASHBOARD"' };
    const signal = new AbortController().signal;
    const symbol = (scope: ExplanationRequest) => search(getSearch(scope, "symbol", "LAUNCHDASHBOARD"), signal, connect);
    const results = await symbol(input);
    expect(results.status).toBe(200);
    expect(await results.json()).toMatchObject({ items: [{ fileId: mainId, name: "launchDashboard" }] });
    const got = await retrieve(input);
    const pinned = { repositoryId, snapshotId: prior.snapshotId, commitSha: prior.commitSha, analysisRunId: succeeded };
    expect(got).toMatchObject({
      kind: "ok", scope: pinned,
      evidence: expect.arrayContaining([
        expect.objectContaining({ kind: "symbol", fileId: mainId, analysisRunId: succeeded }),
        expect.objectContaining({ kind: "dependency", fileId: mainId, analysisRunId: succeeded }),
      ]),
    });
    expect(await readExplanationReferences(pinned, mainId, 0, signal, connect)).toMatchObject({
      ranges: [{ fileId: mainId, path, startOffset: reference.range.start.offset, endOffset: reference.range.end.offset }],
    });
    const partialInput = { ...input, analysisRunId: partial };
    expect(await (await symbol(partialInput)).json()).toMatchObject({ items: [], coverage: { status: "partial" } });
    expect(await retrieve(partialInput)).toMatchObject({ kind: "ok", evidence: [], coverage: { analysis: { status: "partial" } } });
    expect(await readExplanationReferences({ ...pinned, analysisRunId: partial }, mainId, 0, signal, connect))
      .toEqual({ ranges: [], truncated: false });

    for (const invalidScope of [
      { ...input, repositoryId: otherRepositoryId, snapshotId: foreign.snapshotId },
      { ...input, snapshotId: newer.snapshotId }, { ...input, snapshotId: failed.snapshotId },
      { ...input, analysisRunId: failedRun }, { ...input, analysisRunId: queued },
    ]) {
      expect((await symbol(invalidScope)).status).toBe(404);
      expect(await retrieve(invalidScope)).toEqual({ kind: "not_found" });
    }
    const snapshotOnly = { ...input, analysisRunId: null };
    for (const [mode, q] of [["path", path], ["source", "launchDashboard"]] as const) {
      const response = await search(getSearch(snapshotOnly, mode, q), signal, connect);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ snapshotId: prior.snapshotId, items: [{ fileId: mainId }] });
    }
    expect(await retrieve({ ...snapshotOnly, focusFileId: newer.fileIds.get(path)! })).toEqual({ kind: "not_found" });
  });

  it("discards an interrupted explanation read and lends a clean PostgreSQL session afterward", async () => {
    const controller = new AbortController();
    let interruptedPid: number | undefined;
    await expect(withExplanationRead(controller.signal, async (client) => {
      interruptedPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const pending = client.query("SELECT pg_sleep(2)");
      controller.abort();
      return pending;
    }, connect)).rejects.toThrow();
    expect(interruptedPid).toEqual(expect.any(Number));
    const replacement = await db().query<{ pid: number; readOnly: string }>(
      `SELECT pg_backend_pid() AS pid, current_setting('transaction_read_only') AS "readOnly"`,
    );
    expect(replacement.rows[0]).toMatchObject({ readOnly: "off" });
    expect(replacement.rows[0].pid).not.toBe(interruptedPid);
  });
});
