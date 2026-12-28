-- Independent versioned static-logic persistence. Apply once after 0001–0003
-- using ON_ERROR_STOP and --single-transaction. No data migration or grants.

CREATE TABLE public.logic_runs (
    id uuid PRIMARY KEY,
    repository_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    schema_version text NOT NULL,
    pipeline_version text NOT NULL,
    typescript_extractor_version text NOT NULL,
    java_cfg_extractor_version text,
    spring_extractor_version text,
    status text NOT NULL DEFAULT 'queued',
    attempt_count smallint NOT NULL DEFAULT 0,
    eligible_files_total integer NOT NULL,
    files_total integer NOT NULL,
    files_processed integer NOT NULL DEFAULT 0,
    functions_total integer NOT NULL DEFAULT 0,
    source_bytes integer NOT NULL DEFAULT 0,
    ast_nodes_visited integer NOT NULL DEFAULT 0,
    result_bytes integer NOT NULL DEFAULT 0,
    elapsed_ms integer NOT NULL DEFAULT 0,
    coverage_reasons text[] NOT NULL DEFAULT '{}',
    failure_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,

    CONSTRAINT logic_runs_snapshot_repository_fkey FOREIGN KEY (snapshot_id, repository_id)
        REFERENCES public.indexing_jobs (id, repository_id) ON DELETE CASCADE,
    CONSTRAINT logic_runs_id_snapshot_key UNIQUE (id, snapshot_id),
    -- An explicitly disabled Java or Spring extractor is part of the version tuple.
    CONSTRAINT logic_runs_version_key UNIQUE NULLS NOT DISTINCT
        (snapshot_id, schema_version, pipeline_version, typescript_extractor_version,
         java_cfg_extractor_version, spring_extractor_version),
    CONSTRAINT logic_runs_versions_check CHECK (
        schema_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
        AND pipeline_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
        AND typescript_extractor_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
        AND (java_cfg_extractor_version IS NULL OR java_cfg_extractor_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
        AND (spring_extractor_version IS NULL OR (java_cfg_extractor_version IS NOT NULL
            AND spring_extractor_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'))
    ),
    CONSTRAINT logic_runs_status_check CHECK (status IN ('queued', 'running', 'succeeded', 'partial', 'failed')),
    CONSTRAINT logic_runs_attempt_count_check CHECK (attempt_count BETWEEN 0 AND 3),
    CONSTRAINT logic_runs_budget_check CHECK (
        eligible_files_total >= 0 AND files_total = least(eligible_files_total, 100)
        AND files_processed BETWEEN 0 AND files_total
        AND functions_total BETWEEN 0 AND 500 AND functions_total <= files_processed * 25
        AND source_bytes BETWEEN 0 AND 5242880 AND source_bytes <= files_processed * 262144
        AND ast_nodes_visited BETWEEN 0 AND 2000000 AND ast_nodes_visited <= files_processed * 200000
        AND result_bytes BETWEEN 0 AND 2097152 AND (files_processed > 0 OR result_bytes = 0)
        AND elapsed_ms BETWEEN 0 AND 60000
    ),
    CONSTRAINT logic_runs_reasons_check CHECK (
        cardinality(coverage_reasons) <= 32 AND (cardinality(coverage_reasons) = 0 OR
        (array_ndims(coverage_reasons) = 1 AND array_lower(coverage_reasons, 1) = 1
         AND array_to_string(coverage_reasons, ',', '!') ~ '^[a-z][a-z0-9_]{0,63}(,[a-z][a-z0-9_]{0,63})*$'))
    ),
    CONSTRAINT logic_runs_failure_code_check CHECK (failure_code IS NULL OR failure_code IN (
        'logic_interrupted', 'logic_timeout', 'logic_persistence_failed', 'logic_unavailable', 'unknown_error'
    )),
    CONSTRAINT logic_runs_lifecycle_check CHECK (
        (status = 'queued' AND attempt_count < 3 AND started_at IS NULL AND finished_at IS NULL AND failure_code IS NULL
         AND files_processed = 0 AND functions_total = 0 AND source_bytes = 0 AND ast_nodes_visited = 0
         AND result_bytes = 0 AND elapsed_ms = 0 AND cardinality(coverage_reasons) = 0)
        OR (status = 'running' AND attempt_count > 0 AND started_at IS NOT NULL AND finished_at IS NULL
            AND failure_code IS NULL AND cardinality(coverage_reasons) = 0)
        OR (status IN ('succeeded', 'partial') AND attempt_count > 0 AND started_at IS NOT NULL
            AND finished_at IS NOT NULL AND failure_code IS NULL AND files_processed = files_total
            AND ((status = 'succeeded' AND files_total = eligible_files_total AND cardinality(coverage_reasons) = 0)
                 OR (status = 'partial' AND cardinality(coverage_reasons) > 0)))
        OR (status = 'failed' AND attempt_count > 0 AND started_at IS NOT NULL AND finished_at IS NOT NULL
            AND failure_code IS NOT NULL AND cardinality(coverage_reasons) = 0)
    ),
    CONSTRAINT logic_runs_timestamp_order_check CHECK (
        (started_at IS NULL OR started_at >= created_at)
        AND (finished_at IS NULL OR finished_at >= started_at)
    )
);

CREATE INDEX logic_runs_queue_idx ON public.logic_runs (created_at, id) WHERE status = 'queued';
CREATE UNIQUE INDEX logic_runs_one_running_idx ON public.logic_runs ((true)) WHERE status = 'running';
CREATE INDEX logic_runs_published_snapshot_idx
    ON public.logic_runs (repository_id, snapshot_id, finished_at DESC, id DESC)
    WHERE status IN ('succeeded', 'partial');

CREATE TABLE public.logic_file_results (
    id uuid PRIMARY KEY,
    run_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    file_id uuid NOT NULL,
    ordinal integer NOT NULL,
    language text NOT NULL,
    content_sha256 text,
    coverage text NOT NULL,
    reasons text[] NOT NULL DEFAULT '{}',
    function_count integer NOT NULL DEFAULT 0,
    source_bytes integer NOT NULL DEFAULT 0,
    ast_nodes_visited integer NOT NULL DEFAULT 0,
    elapsed_ms integer NOT NULL DEFAULT 0,
    diagnostics jsonb NOT NULL DEFAULT '[]'::jsonb,
    -- Spring is a separate extraction mode and coverage result on the same file.
    spring_coverage text,
    spring_reasons text[] NOT NULL DEFAULT '{}',
    spring_evidence jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT logic_file_results_run_snapshot_fkey FOREIGN KEY (run_id, snapshot_id)
        REFERENCES public.logic_runs (id, snapshot_id) ON DELETE CASCADE,
    CONSTRAINT logic_file_results_file_snapshot_fkey FOREIGN KEY (file_id, snapshot_id)
        REFERENCES public.repository_files (id, indexing_job_id) ON DELETE CASCADE,
    CONSTRAINT logic_file_results_id_scope_key UNIQUE (id, run_id, snapshot_id, file_id),
    CONSTRAINT logic_file_results_run_file_key UNIQUE (run_id, file_id),
    CONSTRAINT logic_file_results_run_ordinal_key UNIQUE (run_id, ordinal),
    CONSTRAINT logic_file_results_language_check CHECK (language IN ('javascript', 'typescript', 'java')),
    CONSTRAINT logic_file_results_budget_check CHECK (
        ordinal BETWEEN 0 AND 99 AND function_count BETWEEN 0 AND 25
        AND source_bytes BETWEEN 0 AND 262144 AND ast_nodes_visited BETWEEN 0 AND 200000
        AND elapsed_ms BETWEEN 0 AND 2500
    ),
    CONSTRAINT logic_file_results_hash_check CHECK (
        (content_sha256 IS NOT NULL AND content_sha256 ~ '^[0-9a-f]{64}$')
        OR (content_sha256 IS NULL AND coverage = 'unsupported' AND function_count = 0
            AND source_bytes = 0 AND ast_nodes_visited = 0 AND diagnostics = '[]'::jsonb
            AND (spring_coverage IS NULL OR spring_coverage = 'unsupported') AND spring_evidence IS NULL)
    ),
    CONSTRAINT logic_file_results_coverage_check CHECK (
        coverage IN ('complete', 'partial', 'unsupported')
        AND ((coverage = 'complete') = (cardinality(reasons) = 0))
        AND (coverage <> 'partial' OR function_count > 0)
    ),
    CONSTRAINT logic_file_results_reasons_check CHECK (
        cardinality(reasons) <= 32 AND (cardinality(reasons) = 0 OR
        (array_ndims(reasons) = 1 AND array_lower(reasons, 1) = 1
         AND array_to_string(reasons, ',', '!') ~ '^[a-z][a-z0-9_]{0,63}(,[a-z][a-z0-9_]{0,63})*$'))
    ),
    CONSTRAINT logic_file_results_diagnostics_check CHECK (
        CASE WHEN jsonb_typeof(diagnostics) = 'array' THEN
            jsonb_array_length(diagnostics) <= 50 AND octet_length(diagnostics::text) <= 65536
        ELSE false END
    ),
    CONSTRAINT logic_file_results_spring_coverage_check CHECK (
        (spring_coverage IS NULL AND cardinality(spring_reasons) = 0 AND spring_evidence IS NULL)
        OR (language = 'java' AND spring_coverage IS NOT NULL AND spring_coverage IN ('complete', 'partial', 'unsupported')
            AND ((spring_coverage = 'complete') = (cardinality(spring_reasons) = 0))
            AND (spring_coverage = 'unsupported' OR spring_evidence IS NOT NULL))
    ),
    CONSTRAINT logic_file_results_spring_reasons_check CHECK (
        cardinality(spring_reasons) <= 32 AND (cardinality(spring_reasons) = 0 OR
        (array_ndims(spring_reasons) = 1 AND array_lower(spring_reasons, 1) = 1
         AND array_to_string(spring_reasons, ',', '!') ~ '^[a-z][a-z0-9_]{0,63}(,[a-z][a-z0-9_]{0,63})*$'))
    ),
    -- The normalized evidence envelope retains only these arrays; run/file identity,
    -- coverage and usage are relational. Validate all nested evidence in application code.
    CONSTRAINT logic_file_results_spring_payload_check CHECK (
        CASE WHEN spring_evidence IS NULL THEN true
        WHEN jsonb_typeof(spring_evidence) = 'object'
            AND jsonb_typeof(spring_evidence->'declarations') = 'array'
            AND jsonb_typeof(spring_evidence->'evidence') = 'array'
            AND jsonb_typeof(spring_evidence->'endpoints') = 'array'
            AND jsonb_typeof(spring_evidence->'diagnostics') = 'array' THEN
            spring_evidence - ARRAY['declarations', 'evidence', 'endpoints', 'diagnostics']::text[] = '{}'::jsonb
            AND octet_length(spring_evidence::text) <= 65536
            AND jsonb_array_length(spring_evidence->'declarations') + jsonb_array_length(spring_evidence->'evidence') <= 512
            AND jsonb_array_length(spring_evidence->'endpoints') <= 25
            AND jsonb_array_length(spring_evidence->'diagnostics') <= 50
            AND (spring_coverage <> 'unsupported' OR (
                jsonb_array_length(spring_evidence->'declarations') = 0
                AND jsonb_array_length(spring_evidence->'evidence') = 0
                AND jsonb_array_length(spring_evidence->'endpoints') = 0))
        ELSE false END
    )
);

CREATE INDEX logic_file_results_file_snapshot_idx ON public.logic_file_results (file_id, snapshot_id);

CREATE TABLE public.logic_functions (
    id uuid PRIMARY KEY,
    file_result_id uuid NOT NULL,
    run_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    file_id uuid NOT NULL,
    ordinal integer NOT NULL,
    function_key text NOT NULL,
    name text,
    coverage text NOT NULL,
    reasons text[] NOT NULL DEFAULT '{}',
    declaration_start_offset integer NOT NULL,
    declaration_end_offset integer NOT NULL,
    declaration_start_line integer NOT NULL,
    declaration_start_column integer NOT NULL,
    declaration_end_line integer NOT NULL,
    declaration_end_column integer NOT NULL,
    body_start_offset integer,
    body_end_offset integer,
    body_start_line integer,
    body_start_column integer,
    body_end_line integer,
    body_end_column integer,
    graph jsonb,

    CONSTRAINT logic_functions_file_result_scope_fkey FOREIGN KEY (file_result_id, run_id, snapshot_id, file_id)
        REFERENCES public.logic_file_results (id, run_id, snapshot_id, file_id) ON DELETE CASCADE,
    CONSTRAINT logic_functions_run_key UNIQUE (run_id, function_key),
    CONSTRAINT logic_functions_run_file_ordinal_key UNIQUE (run_id, file_id, ordinal),
    CONSTRAINT logic_functions_key_check CHECK (function_key ~ '^[0-9a-f]{64}$'),
    CONSTRAINT logic_functions_ordinal_check CHECK (ordinal BETWEEN 0 AND 24),
    CONSTRAINT logic_functions_name_check CHECK (name IS NULL OR length(name) BETWEEN 1 AND 256),
    CONSTRAINT logic_functions_declaration_check CHECK (
        declaration_start_offset BETWEEN 0 AND 262144 AND declaration_end_offset BETWEEN 0 AND 262144
        AND declaration_start_offset < declaration_end_offset
        AND declaration_start_line BETWEEN 1 AND 262145 AND declaration_end_line BETWEEN 1 AND 262145
        AND declaration_start_column BETWEEN 1 AND 262145 AND declaration_end_column BETWEEN 1 AND 262145
        AND (declaration_start_line, declaration_start_column) <= (declaration_end_line, declaration_end_column)
    ),
    CONSTRAINT logic_functions_body_check CHECK (
        num_nonnulls(body_start_offset, body_end_offset, body_start_line, body_start_column, body_end_line, body_end_column) = 0
        OR (num_nonnulls(body_start_offset, body_end_offset, body_start_line, body_start_column, body_end_line, body_end_column) = 6
            AND body_start_offset >= declaration_start_offset AND body_end_offset <= declaration_end_offset
            AND body_start_offset <= body_end_offset
            AND body_start_line BETWEEN 1 AND 262145 AND body_end_line BETWEEN 1 AND 262145
            AND body_start_column BETWEEN 1 AND 262145 AND body_end_column BETWEEN 1 AND 262145
            AND (declaration_start_line, declaration_start_column) <= (body_start_line, body_start_column)
            AND (body_start_line, body_start_column) <= (body_end_line, body_end_column)
            AND (body_end_line, body_end_column) <= (declaration_end_line, declaration_end_column))
    ),
    CONSTRAINT logic_functions_reasons_check CHECK (
        cardinality(reasons) <= 11 AND (cardinality(reasons) = 0 OR
        (array_ndims(reasons) = 1 AND array_lower(reasons, 1) = 1
         AND array_to_string(reasons, ',', '!') ~ '^[a-z][a-z0-9_]{0,63}(,[a-z][a-z0-9_]{0,63})*$'
         AND reasons <@ ARRAY['unsupported_syntax', 'unsupported_control_transfer', 'exception_handling',
            'async_or_generator', 'syntax_error', 'declaration_without_body', 'unresolved_target',
            'ambiguous_target', 'resource_limit', 'parser_failure', 'parser_timeout']::text[]))
    ),
    CONSTRAINT logic_functions_coverage_check CHECK (
        coverage IN ('complete', 'partial', 'unsupported')
        AND ((coverage = 'complete') = (cardinality(reasons) = 0))
        AND ((coverage = 'unsupported') = (graph IS NULL))
        AND ((body_start_offset IS NULL AND coverage = 'unsupported' AND 'declaration_without_body' = ANY(reasons))
             OR (body_start_offset IS NOT NULL AND NOT ('declaration_without_body' = ANY(reasons))))
    ),
    -- SQL enforces a cheap structural envelope and size; semantic graph validation
    -- (source coordinates, deterministic keys, edge targets, reachability) is M11 code.
    CONSTRAINT logic_functions_graph_check CHECK (
        CASE WHEN graph IS NULL THEN true
        WHEN jsonb_typeof(graph) = 'object' AND jsonb_typeof(graph->'id') = 'string'
            AND jsonb_typeof(graph->'nodes') = 'array' AND jsonb_typeof(graph->'edges') = 'array' THEN
            graph - ARRAY['id', 'nodes', 'edges']::text[] = '{}'::jsonb
            AND graph->>'id' ~ '^[0-9a-f]{64}$' AND octet_length(graph::text) <= 65536
            AND jsonb_array_length(graph->'nodes') BETWEEN 3 AND 100
            AND jsonb_array_length(graph->'edges') BETWEEN 1 AND 200
        ELSE false END
    )
);

CREATE INDEX logic_functions_file_result_idx ON public.logic_functions (file_result_id);
CREATE INDEX logic_functions_file_order_idx
    ON public.logic_functions (run_id, file_id, declaration_start_offset, function_key);

-- Read-only publication boundary. Cross-row checks belong here and in the guarded
-- publication transaction, not in CHECK constraints on another table's state.
-- Scope every read by repository/snapshot/run; this is a security-invoker view.
CREATE VIEW public.logic_published_runs WITH (security_invoker = true) AS
SELECT run.*
FROM public.logic_runs AS run
JOIN public.indexing_jobs AS snapshot ON snapshot.id = run.snapshot_id AND snapshot.repository_id = run.repository_id
CROSS JOIN LATERAL (
    SELECT count(*) AS files,
           coalesce(max(file.ordinal), -1) AS last_ordinal,
           coalesce(sum(file.function_count), 0) AS functions,
           coalesce(sum(file.source_bytes), 0) AS source_bytes,
           coalesce(sum(file.ast_nodes_visited), 0) AS ast_nodes_visited,
           coalesce(sum(octet_length(file.diagnostics::text) + coalesce(octet_length(file.spring_evidence::text), 0)
               + actual.graph_bytes), 0) AS payload_bytes,
           coalesce(bool_and(
               file.content_sha256 IS NOT DISTINCT FROM source.content_sha256
               AND source.file_type = 'source'
               AND coalesce(CASE file.language
                   WHEN 'javascript' THEN source.extension IN ('.js', '.jsx')
                   WHEN 'typescript' THEN source.extension IN ('.ts', '.tsx')
                   WHEN 'java' THEN source.extension = '.java'
                   ELSE false END, false)
               AND file.function_count = actual.functions
               AND actual.last_ordinal = file.function_count - 1
               AND (file.language <> 'java' OR run.java_cfg_extractor_version IS NOT NULL)
               AND ((file.spring_coverage IS NOT NULL) = (file.language = 'java' AND run.spring_extractor_version IS NOT NULL))
               AND CASE file.coverage
                   WHEN 'complete' THEN actual.all_complete
                   WHEN 'partial' THEN actual.graphs > 0
                   WHEN 'unsupported' THEN actual.graphs = 0
                   ELSE false END
               AND (run.status <> 'succeeded' OR (file.coverage = 'complete'
                   AND (file.spring_coverage IS NULL OR file.spring_coverage = 'complete')))
           ), true) AS eligible_files
    FROM public.logic_file_results AS file
    JOIN public.repository_files AS source ON source.id = file.file_id AND source.indexing_job_id = file.snapshot_id
    CROSS JOIN LATERAL (
        SELECT count(*) AS functions, count(*) FILTER (WHERE fn.graph IS NOT NULL) AS graphs,
               coalesce(max(fn.ordinal), -1) AS last_ordinal,
               coalesce(bool_and(fn.coverage = 'complete'), true) AS all_complete,
               coalesce(sum(octet_length(fn.graph::text)), 0) AS graph_bytes
        FROM public.logic_functions AS fn WHERE fn.file_result_id = file.id
    ) AS actual
    WHERE file.run_id = run.id
) AS facts
WHERE snapshot.status = 'succeeded' AND run.status IN ('succeeded', 'partial')
    AND run.eligible_files_total = (
        SELECT count(*) FROM public.repository_files AS candidate
        WHERE candidate.indexing_job_id = run.snapshot_id AND candidate.file_type = 'source'
            AND (candidate.extension IN ('.js', '.jsx', '.ts', '.tsx')
                OR (candidate.extension = '.java' AND run.java_cfg_extractor_version IS NOT NULL))
    )
    AND NOT EXISTS (
        SELECT 1 FROM (
            SELECT candidate.id,
                   row_number() OVER (ORDER BY candidate.path COLLATE "C", candidate.id) - 1 AS ordinal
            FROM public.repository_files AS candidate
            WHERE candidate.indexing_job_id = run.snapshot_id AND candidate.file_type = 'source'
                AND (candidate.extension IN ('.js', '.jsx', '.ts', '.tsx')
                    OR (candidate.extension = '.java' AND run.java_cfg_extractor_version IS NOT NULL))
            ORDER BY candidate.path COLLATE "C", candidate.id
            LIMIT 100
        ) AS expected
        LEFT JOIN public.logic_file_results AS selected
            ON selected.run_id = run.id AND selected.ordinal = expected.ordinal AND selected.file_id = expected.id
        WHERE selected.id IS NULL
    )
    AND facts.files = run.files_total AND facts.last_ordinal = run.files_total - 1
    AND facts.functions = run.functions_total AND facts.source_bytes = run.source_bytes
    AND facts.ast_nodes_visited = run.ast_nodes_visited AND facts.payload_bytes <= 2097152
    AND facts.eligible_files;
