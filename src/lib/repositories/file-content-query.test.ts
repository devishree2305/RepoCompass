import { describe, expect, it, vi } from "vitest";
import { getRepositoryFileContent, MAX_STORED_CONTENT_BYTES } from "./file-content-query";

const repositoryId = "123e4567-e89b-12d3-a456-426614174000";
const snapshotId = "123e4567-e89b-12d3-a456-426614174001";
const fileId = "123e4567-e89b-12d3-a456-426614174002";

function row(content = "export const answer = 42;", overrides: Record<string, unknown> = {}) {
  const contentBytes = Buffer.byteLength(content, "utf8");
  return {
    repositoryId,
    snapshotId,
    commitSha: "abc123",
    finishedAt: "2026-12-06T12:34:56.123456Z",
    fileCount: 1,
    fileId,
    path: "src/index.ts",
    language: "TypeScript",
    extension: ".ts",
    fileType: "source" as const,
    sizeBytes: String(contentBytes),
    isEntryPoint: true,
    content,
    contentBytes,
    ...overrides,
  };
}

describe("repository file content query", () => {
  it("uses one parameterized query scoped to the repository, file, successful snapshot, and byte limit", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [row()] });
    const result = await getRepositoryFileContent({ repositoryId, fileId, snapshotId }, { query } as never);
    expect(result).toMatchObject({ kind: "found", value: { repositoryId, snapshot: { id: snapshotId }, file: { id: fileId } } });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([repositoryId, fileId, snapshotId, MAX_STORED_CONTENT_BYTES]);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain("job.status = 'succeeded'");
    expect(sql).toContain("job.repository_id = repository.id");
    expect(sql).toContain("job.id = $3::uuid");
    expect(sql).toContain("file.id = $2::uuid");
    expect(sql).toContain("file.content IS NOT NULL");
    expect(sql).toContain("file.size_bytes <= $4::bigint");
    expect(sql).toContain("octet_length(file.content) <= $4::integer");
    expect(sql).not.toMatch(/content_sha256/i);
    expect(sql).not.toContain("SELECT *");
  });

  it("preserves Unicode source text and reports its UTF-8 byte length", async () => {
    const content = "// café 🌍\nexport const ok = true;\n";
    const query = vi.fn().mockResolvedValue({ rows: [row(content)] });
    const result = await getRepositoryFileContent({ repositoryId, fileId, snapshotId }, { query } as never);
    expect(result).toMatchObject({ kind: "found", value: { file: { content, sizeBytes: Buffer.byteLength(content, "utf8") } } });
  });

  it("preserves empty content as distinct from unavailable null content", async () => {
    const emptyQuery = vi.fn().mockResolvedValue({ rows: [row("")] });
    await expect(getRepositoryFileContent({ repositoryId, fileId, snapshotId }, { query: emptyQuery } as never))
      .resolves.toMatchObject({ kind: "found", value: { file: { content: "", sizeBytes: 0 } } });

    const nullQuery = vi.fn().mockResolvedValue({ rows: [] });
    await expect(getRepositoryFileContent({ repositoryId, fileId, snapshotId }, { query: nullQuery } as never))
      .resolves.toEqual({ kind: "not_found" });
  });

  it("accepts exactly 256 KiB by UTF-8 bytes and relies on the SQL byte predicate for larger content", async () => {
    const exactLimit = `${"é".repeat(131_071)}ab`;
    expect(Buffer.byteLength(exactLimit, "utf8")).toBe(MAX_STORED_CONTENT_BYTES);
    const exactQuery = vi.fn().mockResolvedValue({ rows: [row(exactLimit)] });
    await expect(getRepositoryFileContent({ repositoryId, fileId, snapshotId }, { query: exactQuery } as never))
      .resolves.toMatchObject({ kind: "found", value: { file: { sizeBytes: MAX_STORED_CONTENT_BYTES } } });

    const tooLargeQuery = vi.fn().mockResolvedValue({ rows: [] });
    await expect(getRepositoryFileContent({ repositoryId, fileId, snapshotId }, { query: tooLargeQuery } as never))
      .resolves.toEqual({ kind: "not_found" });
    expect(tooLargeQuery.mock.calls[0][0]).toContain("octet_length(file.content) <= $4::integer");
  });

  it("rejects a row whose actual UTF-8 byte length exceeds the limit even if returned unexpectedly", async () => {
    const tooLarge = "x".repeat(MAX_STORED_CONTENT_BYTES + 1);
    const query = vi.fn().mockResolvedValue({ rows: [row(tooLarge)] });
    await expect(getRepositoryFileContent({ repositoryId, fileId, snapshotId }, { query } as never))
      .rejects.toThrow("Invalid stored file content metadata.");
  });
});
