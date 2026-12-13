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
export function pageSql(mode: Search["mode"]) {
  const symbol = mode === "symbol";
  const position = (side: "start" | "end") => `jsonb_build_object('offset',s.${side}_offset,'line',s.${side}_line,'column',s.${side}_column)`;
  const order = 'tier,path COLLATE "C",pos,id';
  return `WITH scope AS (SELECT j.* ${snapshot}),
    candidates AS MATERIALIZED (
      SELECT f.path, f.language, ${symbol ? "s.id,s.start_offset" : "f.id,0"} AS pos,
      ${fold(symbol ? 's.name' : "split_part(f.path,'/',-1)")} AS name_key,
      ${fold("f.path")} AS path_key, ${fold("$4::text")} AS needle,
      jsonb_build_object('fileId',f.id,'path',f.path,'language',f.language,'fileType',f.file_type,
        'extension',f.extension,'sizeBytes',f.size_bytes,'isEntryPoint',f.is_entry_point)
      ${symbol ? `|| jsonb_build_object('symbolId',s.id,'name',s.name,'kind',s.kind,
        'range',jsonb_build_object('start',${position("start")},'end',${position("end")}))` : ""} AS item
      FROM scope j JOIN repository_files f ON f.indexing_job_id=j.id
      ${symbol ? run + " JOIN analysis_symbols s ON s.run_id=r.id AND s.snapshot_id=j.id AND s.file_id=f.id" : "WHERE $3::uuid IS NULL"}
      LIMIT ${symbol ? 20001 : 1001}
    ), ranked AS (
      SELECT *, CASE WHEN name_key=needle THEN 1
        ${symbol ? "" : "WHEN path_key=needle THEN 2"}
        WHEN starts_with(name_key,needle) THEN 3
        ${symbol ? "" : "WHEN starts_with(path_key,needle) THEN 4"}
        ELSE 5 END AS tier FROM candidates
      WHERE ($5::text IS NULL OR language COLLATE "C"=$5)
        AND ($6::text IS NULL OR starts_with(path COLLATE "C",$6 || '/'))
        AND strpos(${symbol ? "name_key" : "path_key"},needle)>0
    ), anchor AS (SELECT * FROM ranked WHERE id=$7::uuid),
    page AS (SELECT * FROM ranked WHERE $7::uuid IS NULL OR
      (${order}) > (SELECT ${order} FROM anchor) ORDER BY ${order} LIMIT $8::integer)
    SELECT (SELECT count(*) FROM candidates) <= ${symbol ? 20000 : 1000} AS bounded,
      ($7::uuid IS NULL OR EXISTS(SELECT FROM anchor)) AS valid,
      COALESCE((SELECT jsonb_agg(item ORDER BY ${order}) FROM page),'[]'::jsonb) AS items`;
}
