-- RepoCompass MVP repository and indexing snapshot schema.
-- Apply with psql using ON_ERROR_STOP and a single transaction (see README.md).

CREATE TABLE repositories (
    id uuid PRIMARY KEY,
    github_repo_id bigint NOT NULL,
    owner text NOT NULL,
    name text NOT NULL,
    canonical_full_name text NOT NULL,
    default_branch text,
    description text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT repositories_github_repo_id_key UNIQUE (github_repo_id),
    CONSTRAINT repositories_canonical_full_name_key UNIQUE (canonical_full_name),
    CONSTRAINT repositories_github_repo_id_positive CHECK (github_repo_id > 0),
    CONSTRAINT repositories_owner_nonempty CHECK (length(trim(owner)) > 0),
    CONSTRAINT repositories_name_nonempty CHECK (length(trim(name)) > 0),
    CONSTRAINT repositories_canonical_full_name_normalized CHECK (
        length(trim(canonical_full_name)) > 0
        AND canonical_full_name = lower(canonical_full_name)
    )
);

CREATE TABLE indexing_jobs (
    id uuid PRIMARY KEY,
    repository_id uuid NOT NULL,
    status text NOT NULL,
    requested_ref text,
    commit_sha text,
    files_total integer,
    files_processed integer NOT NULL DEFAULT 0,
    error_code text,
    error_message text,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,

    CONSTRAINT indexing_jobs_repository_id_fkey
        FOREIGN KEY (repository_id)
        REFERENCES repositories (id)
        ON DELETE CASCADE,
    CONSTRAINT indexing_jobs_status_check
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    CONSTRAINT indexing_jobs_files_total_nonnegative
        CHECK (files_total IS NULL OR files_total >= 0),
    CONSTRAINT indexing_jobs_files_processed_nonnegative
        CHECK (files_processed >= 0),
    CONSTRAINT indexing_jobs_progress_within_total
        CHECK (files_total IS NULL OR files_processed <= files_total),
    CONSTRAINT indexing_jobs_finish_timestamp_matches_status CHECK (
        (status IN ('queued', 'running') AND finished_at IS NULL)
        OR (status IN ('succeeded', 'failed') AND finished_at IS NOT NULL)
    )
);

CREATE INDEX indexing_jobs_repository_created_at_idx
    ON indexing_jobs (repository_id, created_at DESC);

CREATE UNIQUE INDEX indexing_jobs_one_active_per_repository_idx
    ON indexing_jobs (repository_id)
    WHERE status IN ('queued', 'running');

CREATE INDEX indexing_jobs_latest_successful_idx
    ON indexing_jobs (repository_id, finished_at DESC, id DESC)
    WHERE status = 'succeeded';

CREATE TABLE repository_files (
    id uuid PRIMARY KEY,
    indexing_job_id uuid NOT NULL,
    path text NOT NULL,
    extension text,
    file_type text NOT NULL,
    language text,
    size_bytes bigint NOT NULL,
    is_entry_point boolean NOT NULL DEFAULT false,
    content text,
    content_sha256 text,

    CONSTRAINT repository_files_indexing_job_id_fkey
        FOREIGN KEY (indexing_job_id)
        REFERENCES indexing_jobs (id)
        ON DELETE CASCADE,
    CONSTRAINT repository_files_job_path_key UNIQUE (indexing_job_id, path),
    CONSTRAINT repository_files_path_nonempty CHECK (length(path) > 0),
    CONSTRAINT repository_files_path_relative CHECK (
        path !~ '(^/|(^|/)\.\.?(/|$))'
    ),
    CONSTRAINT repository_files_extension_normalized CHECK (
        extension IS NULL OR extension = lower(extension)
    ),
    CONSTRAINT repository_files_file_type_check
        CHECK (file_type IN ('source', 'config', 'documentation', 'other')),
    CONSTRAINT repository_files_size_nonnegative CHECK (size_bytes >= 0),
    CONSTRAINT repository_files_content_hash_pair CHECK (
        (content IS NULL) = (content_sha256 IS NULL)
    ),
    CONSTRAINT repository_files_content_sha256_format CHECK (
        content_sha256 IS NULL OR content_sha256 ~ '^[0-9a-f]{64}$'
    )
);
