import type { Search } from "./params";

// Identifiers and SQL fragments here are selected only by the validated enum.
const snapshot = `FROM indexing_jobs j JOIN repositories repo ON repo.id=j.repository_id
  WHERE repo.id=$1::uuid AND j.id=$2::uuid AND j.status='succeeded'`;
const run = `JOIN analysis_runs r ON r.repository_id=j.repository_id AND r.snapshot_id=j.id
  AND r.id=$3::uuid AND r.status IN ('partial','succeeded')`;

export function scopeSql(symbol: boolean) {
  return symbol ? `SELECT j.commit_sha, jsonb_build_object('basis','published_symbols',
    'status',r.status,'complete',r.coverage_complete,'indexedFiles',j.indexed_files,'totalFiles',r.files_total,
    'analyzedFiles',r.files_analyzed,'skippedFiles',r.files_skipped,'reasons',
    COALESCE((SELECT jsonb_agg(reason ORDER BY n) FROM jsonb_array_elements_text(r.coverage_reasons)
      WITH ORDINALITY AS reasons(reason,n) WHERE n<=20 AND length(reason)<=100),'[]'::jsonb),
    'reasonsTruncated',jsonb_array_length(r.coverage_reasons)>20 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(r.coverage_reasons) AS omitted(reason)
      WHERE length(reason)>100)) AS coverage
    FROM (${ 'SELECT j.*, (SELECT count(*) FROM (SELECT 1 FROM repository_files f WHERE f.indexing_job_id=j.id LIMIT 1001) bounded_files) AS indexed_files ' + snapshot }) j ${run}` :
    `SELECT j.commit_sha,jsonb_build_object('basis','indexed_files','indexedFiles',
      (SELECT count(*) FROM (SELECT 1 FROM repository_files f WHERE f.indexing_job_id=j.id LIMIT 1001) bounded_files)) AS coverage ${snapshot}`;
}

const fold = (expr: string) => `translate(${expr},'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') COLLATE "C"`;
export const SOURCE_FILE_BYTES = 256 * 1024;
export const SOURCE_SNAPSHOT_BYTES = 20 * 1024 * 1024;
export const SOURCE_PAGE_BYTES = 20 * SOURCE_FILE_BYTES;

export const sourceScopeSql = `WITH snapshot AS (SELECT j.id,j.commit_sha ${snapshot}),
  sizes AS MATERIALIZED (
    SELECT f.content IS NOT NULL AS stored, f.size_bytes, octet_length(f.content) AS bytes
    FROM snapshot j JOIN repository_files f ON f.indexing_job_id=j.id LIMIT 1001
  ), budget AS (
    SELECT count(*) AS indexed, count(*) FILTER (WHERE stored) AS stored,
      coalesce(sum(bytes),0) AS bytes,
      coalesce(bool_and(size_bytes<=${SOURCE_FILE_BYTES} AND bytes<=${SOURCE_FILE_BYTES}) FILTER (WHERE stored),true) AS files_valid
    FROM sizes
  )
  SELECT j.commit_sha, indexed<=1000 AND files_valid AND bytes<=${SOURCE_SNAPSHOT_BYTES} AS bounded,
    jsonb_build_object('basis','stored_text','indexedFiles',indexed,'storedTextFiles',stored,
      'storedTextBytes',bytes) AS coverage
  FROM snapshot j CROSS JOIN budget`;

const sourceOrder = 'path COLLATE "C",id';
function buildSourcePageSql(implementationFirst: boolean) {
  // Penalize explicit test, spec, fixture and mock words in paths, including
  // integration-test helpers. The public Source page keeps its original order.
  const rank = implementationFirst ? `,CASE
      WHEN f.path COLLATE "C" ~* '(^|[./_-])(tests?|specs?|fixtures?|mocks?)([./_-]|$)' THEN 2
      WHEN f.file_type='source' THEN 0 ELSE 1 END AS implementation_rank` : "";
  const order = implementationFirst ? "implementation_rank," + sourceOrder : sourceOrder;
  const projectionOrder = (implementationFirst ? "e.implementation_rank," : "") + 'e.path COLLATE "C",e.id';
  const anchor = implementationFirst ? "" : ", anchor AS (SELECT * FROM matches WHERE id=$7::uuid)";
  const seek = implementationFirst
    ? "$7::uuid IS NULL"
    : `$7::uuid IS NULL OR\n      (${sourceOrder}) > (SELECT ${sourceOrder} FROM anchor)`;
  const valid = implementationFirst ? "$7::uuid IS NULL" : "$7::uuid IS NULL OR EXISTS(SELECT FROM anchor)";
  return `WITH scope AS (SELECT j.id ${snapshot}),
  matches AS MATERIALIZED (
    SELECT f.id,f.path${rank} FROM scope j JOIN repository_files f ON f.indexing_job_id=j.id
    WHERE $3::uuid IS NULL AND f.content IS NOT NULL
      AND ($5::text IS NULL OR f.language COLLATE "C"=$5)
      AND ($6::text IS NULL OR starts_with(f.path COLLATE "C",$6 || '/'))
      AND strpos(f.content COLLATE "C",$4::text)>0
  )${anchor},
  page AS MATERIALIZED (
    SELECT * FROM matches WHERE ${seek}
    ORDER BY ${order} LIMIT $8::integer
  ), emitted AS MATERIALIZED (SELECT * FROM page ORDER BY ${order} LIMIT ($8::integer - 1))
  SELECT true AS bounded, (${valid}) AS valid,
    (SELECT count(*) FROM page) > ($8::integer - 1) AS "hasMore",
    coalesce((SELECT jsonb_agg(jsonb_build_object(
      'fileId',f.id,'path',f.path,'language',f.language,'fileType',f.file_type,
      'extension',f.extension,'sizeBytes',f.size_bytes,'isEntryPoint',f.is_entry_point,
      'content',f.content) ORDER BY ${projectionOrder})
      FROM emitted e JOIN repository_files f ON f.id=e.id
      JOIN scope j ON f.indexing_job_id=j.id),'[]'::jsonb) AS items`;
}

export const sourcePageSql = buildSourcePageSql(false);
export const explanationSourcePageSql = buildSourcePageSql(true);

const rankedOrder = 'tier,path COLLATE "C",pos,id';
const position = (side: "start" | "end") => `jsonb_build_object('offset',s.${side}_offset,'line',s.${side}_line,'column',s.${side}_column)`;

function symbolPageSql(hasAnchor: boolean) {
  const rankedStorage = hasAnchor ? "MATERIALIZED" : "NOT MATERIALIZED";
  const anchor = hasAnchor ? `anchor AS (SELECT * FROM ranked WHERE id=$7::uuid),` : "";
  const seek = hasAnchor ? `(${rankedOrder}) > (SELECT ${rankedOrder} FROM anchor)` : "$7::uuid IS NULL";
  const valid = hasAnchor ? "EXISTS(SELECT FROM anchor)" : "$7::uuid IS NULL";
  return `WITH scope AS MATERIALIZED (
    SELECT j.id AS snapshot_id,r.id AS run_id FROM (SELECT j.* ${snapshot}) j ${run}
  ), budget AS MATERIALIZED (
    SELECT count(*)<=20000 AS bounded FROM (
      SELECT 1 FROM analysis_symbols s
      WHERE s.run_id=$3::uuid AND s.snapshot_id=$2::uuid AND EXISTS (SELECT FROM scope)
      LIMIT 20001
    ) AS counted
  ), scored AS NOT MATERIALIZED (
    SELECT s.id,s.file_id,s.start_offset AS pos,
      strpos(${fold("s.name")},${fold("$4::text")}) AS match_at,
      char_length(s.name) AS name_length
    FROM analysis_symbols s
    WHERE s.run_id=$3::uuid AND s.snapshot_id=$2::uuid
      AND (SELECT bounded FROM budget) AND EXISTS (SELECT FROM scope)
    OFFSET 0
  ), ranked AS ${rankedStorage} (
    SELECT h.id,h.file_id,h.pos,f.path,CASE
      WHEN h.match_at=1 AND h.name_length=char_length($4::text) THEN 1
      WHEN h.match_at=1 THEN 3 ELSE 5 END AS tier
    FROM scored h
    JOIN repository_files f ON f.id=h.file_id AND f.indexing_job_id=$2::uuid
    WHERE ($5::text IS NULL OR f.language COLLATE "C"=$5)
      AND ($6::text IS NULL OR starts_with(f.path COLLATE "C",$6 || '/'))
      AND h.match_at>0
  ), ${anchor}
  page AS MATERIALIZED (
    SELECT * FROM ranked WHERE ${seek}
    ORDER BY ${rankedOrder} LIMIT $8::integer
  )
  SELECT bounded, (${valid}) AS valid,
    coalesce((SELECT jsonb_agg(jsonb_build_object(
      'fileId',f.id,'path',f.path,'language',f.language,'fileType',f.file_type,
      'extension',f.extension,'sizeBytes',f.size_bytes,'isEntryPoint',f.is_entry_point,
      'symbolId',s.id,'name',s.name,'kind',s.kind,
      'range',jsonb_build_object('start',${position("start")},'end',${position("end")}))
      ORDER BY p.tier,p.path COLLATE "C",p.pos,p.id)
      FROM page p JOIN analysis_symbols s ON s.id=p.id AND s.run_id=$3::uuid
        AND s.snapshot_id=$2::uuid AND s.file_id=p.file_id
      JOIN repository_files f ON f.id=p.file_id AND f.indexing_job_id=$2::uuid),'[]'::jsonb) AS items
  FROM budget`;
}

// OFFSET 0 keeps PostgreSQL from inlining and evaluating the match expression
// separately for filtering and ranking. First pages need no stored ranked set.
const symbolFirstPage = symbolPageSql(false);
const symbolNextPage = symbolPageSql(true);

export function pageSql(mode: Search["mode"], hasAnchor = false) {
  if (mode === "source") return sourcePageSql;
  if (mode === "symbol") return hasAnchor ? symbolNextPage : symbolFirstPage;
  const order = rankedOrder;
  return `WITH scope AS (SELECT j.* ${snapshot}),
    candidates AS MATERIALIZED (
      SELECT f.path, f.language, f.id,0 AS pos,
      ${fold("split_part(f.path,'/',-1)")} AS name_key,
      ${fold("f.path")} AS path_key, ${fold("$4::text")} AS needle,
      jsonb_build_object('fileId',f.id,'path',f.path,'language',f.language,'fileType',f.file_type,
        'extension',f.extension,'sizeBytes',f.size_bytes,'isEntryPoint',f.is_entry_point) AS item
      FROM scope j JOIN repository_files f ON f.indexing_job_id=j.id
      WHERE $3::uuid IS NULL
      LIMIT 1001
    ), ranked AS (
      SELECT *, CASE WHEN name_key=needle THEN 1
        WHEN path_key=needle THEN 2
        WHEN starts_with(name_key,needle) THEN 3
        WHEN starts_with(path_key,needle) THEN 4
        ELSE 5 END AS tier FROM candidates
      WHERE ($5::text IS NULL OR language COLLATE "C"=$5)
        AND ($6::text IS NULL OR starts_with(path COLLATE "C",$6 || '/'))
        AND strpos(path_key,needle)>0
    ), anchor AS (SELECT * FROM ranked WHERE id=$7::uuid),
    page AS (SELECT * FROM ranked WHERE $7::uuid IS NULL OR
      (${order}) > (SELECT ${order} FROM anchor) ORDER BY ${order} LIMIT $8::integer)
    SELECT (SELECT count(*) FROM candidates) <= 1000 AS bounded,
      ($7::uuid IS NULL OR EXISTS(SELECT FROM anchor)) AS valid,
      COALESCE((SELECT jsonb_agg(item ORDER BY ${order}) FROM page),'[]'::jsonb) AS items`;
}
