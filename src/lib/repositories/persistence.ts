import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { GitHubRepositoryMetadata } from "../github/client";

export interface PersistedRepository {
  id: string;
  githubRepoId: string;
  owner: string;
  name: string;
  canonicalFullName: string;
  defaultBranch: string | null;
  description: string | null;
}

interface RepositoryRow {
  id: string;
  githubRepoId: string;
  owner: string;
  name: string;
  canonicalFullName: string;
  defaultBranch: string | null;
  description: string | null;
}

export class InvalidGitHubRepositoryIdError extends Error {
  constructor() {
    super("A positive safe-integer GitHub repository ID is required.");
    this.name = "InvalidGitHubRepositoryIdError";
  }
}

export function isValidGitHubRepositoryId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Insert or refresh repository metadata using GitHub's stable repository ID. */
export async function upsertRepository(
  client: Pick<PoolClient, "query">,
  metadata: GitHubRepositoryMetadata,
): Promise<PersistedRepository> {
  if (!isValidGitHubRepositoryId(metadata.githubRepoId)) {
    throw new InvalidGitHubRepositoryIdError();
  }

  const canonicalFullName = `${metadata.owner}/${metadata.name}`.toLowerCase();
  const result = await client.query<RepositoryRow>(
    `
      INSERT INTO repositories (
        id,
        github_repo_id,
        owner,
        name,
        canonical_full_name,
        default_branch,
        description
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT ON CONSTRAINT repositories_github_repo_id_key
      DO UPDATE SET
        owner = EXCLUDED.owner,
        name = EXCLUDED.name,
        canonical_full_name = EXCLUDED.canonical_full_name,
        default_branch = EXCLUDED.default_branch,
        description = EXCLUDED.description,
        updated_at = now()
      RETURNING
        id,
        github_repo_id::text AS "githubRepoId",
        owner,
        name,
        canonical_full_name AS "canonicalFullName",
        default_branch AS "defaultBranch",
        description
    `,
    [
      randomUUID(),
      String(metadata.githubRepoId),
      metadata.owner,
      metadata.name,
      canonicalFullName,
      metadata.defaultBranch,
      metadata.description,
    ],
  );

  const repository = result.rows[0];
  if (!repository) {
    throw new Error("Repository upsert returned no row.");
  }

  return repository;
}
