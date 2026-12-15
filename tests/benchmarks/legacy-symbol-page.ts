// M7.2 symbol statement, retained only to compare plans on the same fixture.
export const legacySymbolPageSql = `WITH scope AS (SELECT j.* FROM indexing_jobs j JOIN repositories repo ON repo.id=j.repository_id
  WHERE repo.id=$1::uuid AND j.id=$2::uuid AND j.status='succeeded'),
    candidates AS MATERIALIZED (
      SELECT f.path, f.language, s.id,s.start_offset AS pos,
      translate(s.name,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') COLLATE "C" AS name_key,
      translate(f.path,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') COLLATE "C" AS path_key,
      translate($4::text,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') COLLATE "C" AS needle,
      jsonb_build_object('fileId',f.id,'path',f.path,'language',f.language,'fileType',f.file_type,
        'extension',f.extension,'sizeBytes',f.size_bytes,'isEntryPoint',f.is_entry_point)
      || jsonb_build_object('symbolId',s.id,'name',s.name,'kind',s.kind,
        'range',jsonb_build_object(
          'start',jsonb_build_object('offset',s.start_offset,'line',s.start_line,'column',s.start_column),
          'end',jsonb_build_object('offset',s.end_offset,'line',s.end_line,'column',s.end_column))) AS item
      FROM scope j JOIN repository_files f ON f.indexing_job_id=j.id
      JOIN analysis_runs r ON r.repository_id=j.repository_id AND r.snapshot_id=j.id
        AND r.id=$3::uuid AND r.status IN ('partial','succeeded')
      JOIN analysis_symbols s ON s.run_id=r.id AND s.snapshot_id=j.id AND s.file_id=f.id
      LIMIT 20001
    ), ranked AS (
      SELECT *, CASE WHEN name_key=needle THEN 1 WHEN starts_with(name_key,needle) THEN 3 ELSE 5 END AS tier
      FROM candidates
      WHERE ($5::text IS NULL OR language COLLATE "C"=$5)
        AND ($6::text IS NULL OR starts_with(path COLLATE "C",$6 || '/'))
        AND strpos(name_key,needle)>0
    ), anchor AS (SELECT * FROM ranked WHERE id=$7::uuid),
    page AS (SELECT * FROM ranked WHERE $7::uuid IS NULL OR
      (tier,path COLLATE "C",pos,id) > (SELECT tier,path COLLATE "C",pos,id FROM anchor)
      ORDER BY tier,path COLLATE "C",pos,id LIMIT $8::integer)
    SELECT (SELECT count(*) FROM candidates) <= 20000 AS bounded,
      ($7::uuid IS NULL OR EXISTS(SELECT FROM anchor)) AS valid,
      COALESCE((SELECT jsonb_agg(item ORDER BY tier,path COLLATE "C",pos,id) FROM page),'[]'::jsonb) AS items`;
