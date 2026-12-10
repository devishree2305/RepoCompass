-- Versioned, snapshot-pinned JavaScript/TypeScript analysis persistence.
-- Apply after 0001 with psql --single-transaction (see this directory's README).

-- PostgreSQL requires a unique constraint over the complete referenced column
-- set for composite foreign keys. The UUID columns remain their primary keys.
ALTER TABLE indexing_jobs
    ADD CONSTRAINT indexing_jobs_id_repository_id_key UNIQUE (id, repository_id);

ALTER TABLE repository_files
    ADD CONSTRAINT repository_files_id_indexing_job_id_key UNIQUE (id, indexing_job_id);

CREATE TABLE analysis_runs (
    id uuid PRIMARY KEY,
    repository_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    pipeline_version text NOT NULL,
    parser_version text NOT NULL,
    status text NOT NULL DEFAULT 'queued',
    attempt_count smallint NOT NULL DEFAULT 0,
    files_total integer NOT NULL,
    files_processed integer NOT NULL DEFAULT 0,
    files_analyzed integer NOT NULL DEFAULT 0,
    files_skipped integer NOT NULL DEFAULT 0,
    symbols_total integer NOT NULL DEFAULT 0,
    references_total integer NOT NULL DEFAULT 0,
    coverage_complete boolean NOT NULL DEFAULT false,
    coverage_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
    coverage_report jsonb,
    failure_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,

    CONSTRAINT analysis_runs_snapshot_version_key UNIQUE (snapshot_id, pipeline_version, parser_version),
    CONSTRAINT analysis_runs_id_snapshot_id_key UNIQUE (id, snapshot_id),
    CONSTRAINT analysis_runs_snapshot_repository_fkey
        FOREIGN KEY (snapshot_id, repository_id)
        REFERENCES indexing_jobs (id, repository_id) ON DELETE CASCADE,
    CONSTRAINT analysis_runs_status_check
        CHECK (status IN ('queued', 'running', 'succeeded', 'partial', 'failed')),
    CONSTRAINT analysis_runs_versions_nonempty CHECK (
        length(trim(pipeline_version)) BETWEEN 1 AND 100
        AND length(trim(parser_version)) BETWEEN 1 AND 100
    ),
    CONSTRAINT analysis_runs_attempt_count_check CHECK (attempt_count BETWEEN 0 AND 10),
    CONSTRAINT analysis_runs_counts_nonnegative CHECK (
        files_total >= 0 AND files_processed >= 0 AND files_analyzed >= 0
        AND files_skipped >= 0 AND symbols_total >= 0 AND references_total >= 0
    ),
    CONSTRAINT analysis_runs_file_progress_check CHECK (
        files_processed <= files_total AND files_analyzed + files_skipped <= files_processed
    ),
    CONSTRAINT analysis_runs_coverage_reasons_array CHECK (jsonb_typeof(coverage_reasons) = 'array'),
    CONSTRAINT analysis_runs_lifecycle_check CHECK (
        (status = 'queued' AND started_at IS NULL AND finished_at IS NULL AND failure_code IS NULL)
        OR (status = 'running' AND started_at IS NOT NULL AND finished_at IS NULL AND failure_code IS NULL)
        OR (status IN ('succeeded', 'partial') AND started_at IS NOT NULL AND finished_at IS NOT NULL AND failure_code IS NULL
            AND coverage_report IS NOT NULL
            AND files_processed = files_total AND files_analyzed + files_skipped = files_processed)
        OR (status = 'failed' AND started_at IS NOT NULL AND finished_at IS NOT NULL AND failure_code IS NOT NULL)
    ),
    CONSTRAINT analysis_runs_coverage_report_object CHECK (coverage_report IS NULL OR jsonb_typeof(coverage_report) = 'object'),
    CONSTRAINT analysis_runs_published_coverage_check CHECK (
        (status <> 'succeeded' OR (coverage_complete AND jsonb_array_length(coverage_reasons) = 0))
        AND (status <> 'partial' OR (NOT coverage_complete AND jsonb_array_length(coverage_reasons) > 0))
    ),
    CONSTRAINT analysis_runs_failure_code_check CHECK (
        failure_code IS NULL OR failure_code IN ('analysis_interrupted', 'analysis_timeout',
          'analysis_persistence_failed', 'analysis_unavailable', 'unknown_error')
    )
);

CREATE INDEX analysis_runs_queue_idx ON analysis_runs (created_at, id) WHERE status = 'queued';
CREATE INDEX analysis_runs_published_snapshot_idx
    ON analysis_runs (snapshot_id, pipeline_version, parser_version, finished_at DESC, id DESC)
    WHERE status IN ('succeeded', 'partial');

CREATE TABLE analysis_file_results (
    id uuid PRIMARY KEY,
    run_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    file_id uuid NOT NULL,
    outcome text NOT NULL,
    skip_reason text,
    failure_code text,
    parser_language text,
    parser_script_kind text,
    symbol_count integer NOT NULL DEFAULT 0,
    reference_count integer NOT NULL DEFAULT 0,
    diagnostics jsonb NOT NULL DEFAULT '[]'::jsonb,
    ast_nodes_visited integer NOT NULL DEFAULT 0,
    traversal_truncated boolean NOT NULL DEFAULT false,
    symbols_truncated boolean NOT NULL DEFAULT false,
    module_references_truncated boolean NOT NULL DEFAULT false,
    bindings_truncated boolean NOT NULL DEFAULT false,
    bounded_values_truncated boolean NOT NULL DEFAULT false,
    diagnostics_truncated boolean NOT NULL DEFAULT false,
    result_truncated boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT analysis_file_results_id_scope_key UNIQUE (id, run_id, snapshot_id, file_id),
    CONSTRAINT analysis_file_results_run_file_key UNIQUE (run_id, file_id),
    CONSTRAINT analysis_file_results_run_snapshot_fkey
        FOREIGN KEY (run_id, snapshot_id) REFERENCES analysis_runs (id, snapshot_id) ON DELETE CASCADE,
    CONSTRAINT analysis_file_results_file_snapshot_fkey
        FOREIGN KEY (file_id, snapshot_id) REFERENCES repository_files (id, indexing_job_id) ON DELETE CASCADE,
    CONSTRAINT analysis_file_results_outcome_check
        CHECK (outcome IN ('parsed', 'partial', 'unsupported', 'skipped', 'failed')),
    CONSTRAINT analysis_file_results_parser_metadata_check CHECK (
        (outcome IN ('parsed', 'partial') AND parser_language IS NOT NULL AND parser_script_kind IS NOT NULL
          AND ((parser_language = 'javascript' AND parser_script_kind IN ('js', 'jsx'))
            OR (parser_language = 'typescript' AND parser_script_kind IN ('ts', 'tsx'))))
        OR (outcome IN ('unsupported', 'skipped', 'failed') AND parser_language IS NULL AND parser_script_kind IS NULL)
    ),
    CONSTRAINT analysis_file_results_counts_nonnegative CHECK (
        symbol_count >= 0 AND reference_count >= 0 AND ast_nodes_visited >= 0
    ),
    CONSTRAINT analysis_file_results_diagnostics_array CHECK (jsonb_typeof(diagnostics) = 'array'),
    CONSTRAINT analysis_file_results_reason_check CHECK (
        (outcome IN ('skipped', 'unsupported') AND skip_reason IS NOT NULL AND failure_code IS NULL)
        OR (outcome = 'failed' AND failure_code IS NOT NULL AND skip_reason IS NULL)
        OR (outcome IN ('parsed', 'partial') AND skip_reason IS NULL AND failure_code IS NULL)
    ),
    CONSTRAINT analysis_file_results_skip_reason_format CHECK (
        skip_reason IS NULL OR skip_reason ~ '^[a-z][a-z0-9_]{0,63}$'
    ),
    CONSTRAINT analysis_file_results_failure_code_check CHECK (
        failure_code IS NULL OR failure_code IN ('analysis_interrupted', 'analysis_timeout',
          'analysis_persistence_failed', 'analysis_unavailable', 'unknown_error', 'invalid_source',
          'parser_timeout', 'parser_unavailable', 'parser_queue_full', 'parser_failure')
    )
);

CREATE INDEX analysis_file_results_run_outcome_idx ON analysis_file_results (run_id, outcome, file_id);

CREATE TABLE analysis_symbols (
    id uuid PRIMARY KEY,
    run_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    file_id uuid NOT NULL,
    file_result_id uuid NOT NULL,
    ordinal integer NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    parent_name text,
    parent_kind text,
    export_metadata jsonb NOT NULL,
    start_offset integer NOT NULL,
    end_offset integer NOT NULL,
    start_line integer NOT NULL,
    start_column integer NOT NULL,
    end_line integer NOT NULL,
    end_column integer NOT NULL,

    CONSTRAINT analysis_symbols_run_file_ordinal_key UNIQUE (run_id, file_id, ordinal),
    CONSTRAINT analysis_symbols_file_result_fkey
        FOREIGN KEY (file_result_id, run_id, snapshot_id, file_id)
        REFERENCES analysis_file_results (id, run_id, snapshot_id, file_id) ON DELETE CASCADE,
    CONSTRAINT analysis_symbols_kind_check
        CHECK (kind IN ('function', 'class', 'method', 'constructor', 'interface', 'type', 'enum', 'variable')),
    CONSTRAINT analysis_symbols_name_length_check CHECK (length(name) BETWEEN 1 AND 512),
    CONSTRAINT analysis_symbols_parent_pair_check CHECK ((parent_name IS NULL) = (parent_kind IS NULL)),
    CONSTRAINT analysis_symbols_export_object_check CHECK (jsonb_typeof(export_metadata) = 'object'),
    CONSTRAINT analysis_symbols_range_check CHECK (
        ordinal >= 0 AND start_offset >= 0 AND end_offset >= start_offset
        AND start_line >= 1 AND end_line >= start_line AND start_column >= 1 AND end_column >= 1
        AND (end_line > start_line OR end_column >= start_column)
    )
);

CREATE INDEX analysis_symbols_file_outline_idx ON analysis_symbols (run_id, file_id, start_offset, ordinal);
CREATE INDEX analysis_symbols_name_idx ON analysis_symbols (run_id, lower(name), file_id);

CREATE TABLE analysis_references (
    id uuid PRIMARY KEY,
    run_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    source_file_id uuid NOT NULL,
    source_file_result_id uuid NOT NULL,
    target_file_id uuid,
    ordinal integer NOT NULL,
    kind text NOT NULL,
    specifier text,
    specifier_truncated boolean NOT NULL DEFAULT false,
    resolution_status text NOT NULL,
    resolution_reason text,
    external_kind text,
    type_only boolean NOT NULL DEFAULT false,
    bindings jsonb NOT NULL DEFAULT '[]'::jsonb,
    start_offset integer NOT NULL,
    end_offset integer NOT NULL,
    start_line integer NOT NULL,
    start_column integer NOT NULL,
    end_line integer NOT NULL,
    end_column integer NOT NULL,

    CONSTRAINT analysis_references_source_ordinal_key UNIQUE (run_id, source_file_id, ordinal),
    CONSTRAINT analysis_references_source_result_fkey
        FOREIGN KEY (source_file_result_id, run_id, snapshot_id, source_file_id)
        REFERENCES analysis_file_results (id, run_id, snapshot_id, file_id) ON DELETE CASCADE,
    CONSTRAINT analysis_references_target_snapshot_fkey
        FOREIGN KEY (target_file_id, snapshot_id)
        REFERENCES repository_files (id, indexing_job_id) ON DELETE CASCADE,
    CONSTRAINT analysis_references_kind_check CHECK (
        kind IN ('import', 're-export', 'local-export', 'local-alias', 'export-all', 'dynamic-import',
          'computed-import', 'require', 'nonliteral-require', 'import-equals', 'import-type')
    ),
    CONSTRAINT analysis_references_resolution_check CHECK (
        resolution_status IN ('internal', 'external', 'unresolved', 'ambiguous', 'unsupported', 'local')
    ),
    CONSTRAINT analysis_references_external_kind_check CHECK (
        external_kind IS NULL OR external_kind IN ('node_builtin', 'bare_package')
    ),
    CONSTRAINT analysis_references_target_rule_check CHECK (
        (resolution_status = 'internal' AND target_file_id IS NOT NULL AND external_kind IS NULL)
        OR (resolution_status = 'external' AND target_file_id IS NULL AND external_kind IS NOT NULL)
        OR (resolution_status NOT IN ('internal', 'external') AND target_file_id IS NULL AND external_kind IS NULL)
    ),
    CONSTRAINT analysis_references_specifier_length_check CHECK (specifier IS NULL OR length(specifier) <= 512),
    CONSTRAINT analysis_references_reason_format CHECK (
        resolution_reason IS NULL OR resolution_reason ~ '^[a-z][a-z0-9_]{0,63}$'
    ),
    CONSTRAINT analysis_references_bindings_array CHECK (jsonb_typeof(bindings) = 'array'),
    CONSTRAINT analysis_references_range_check CHECK (
        ordinal >= 0 AND start_offset >= 0 AND end_offset >= start_offset
        AND start_line >= 1 AND end_line >= start_line AND start_column >= 1 AND end_column >= 1
        AND (end_line > start_line OR end_column >= start_column)
    )
);

CREATE INDEX analysis_references_outgoing_idx ON analysis_references (run_id, source_file_id, start_offset, ordinal);
CREATE INDEX analysis_references_incoming_idx ON analysis_references (run_id, target_file_id, source_file_id)
    WHERE target_file_id IS NOT NULL;
CREATE INDEX analysis_references_specifier_idx ON analysis_references (run_id, specifier)
    WHERE specifier IS NOT NULL;
