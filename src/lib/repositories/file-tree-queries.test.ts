import { describe, expect, it, vi } from "vitest";
import { decodeFileTreeCursor } from "../api/file-tree-cursor";
import { getRepositoryFileTreePage } from "./file-tree-queries";

const repositoryId = "123e4567-e89b-12d3-a456-426614174000";
const snapshotId = "123e4567-e89b-12d3-a456-426614174001";
const finishedAt = "2026-12-06T12:34:56.123456Z";

function row(overrides: Record<string, unknown> = {}) {
  return {
    repositoryId,
    snapshotId,
    commitSha: "abc123",
    finishedAt,
    fileCount: 2,
    directoryExists: true,
    childName: null,
    childIsDirectory: null,
    childFileId: null,
    childPath: null,
    extension: null,
    fileType: null,
    language: null,
    sizeBytes: null,
    isEntryPoint: null,
    ...overrides,
  };
}

describe("repository file tree query", () => {
  it("selects the latest successful snapshot and derives deduplicated children without content fields", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [
      row({ childName: "src", childIsDirectory: true, childPath: "src" }),
      row({ childName: "README.md", childIsDirectory: false, childFileId: "123e4567-e89b-12d3-a456-426614174002", childPath: "README.md", extension: ".md", fileType: "documentation", language: "Markdown", sizeBytes: "13", isEntryPoint: false }),
    ] });
    const result = await getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: null, limit: 20, cursor: null }, { query } as never);
    expect(result).toMatchObject({
      kind: "page",
      snapshot: { id: snapshotId, commitSha: "abc123", finishedAt, fileCount: 2 },
      children: [
        { type: "directory", name: "src", path: "src", hasChildren: true },
        { type: "file", name: "README.md", path: "README.md", sizeBytes: 13, fileType: "documentation" },
      ],
    });
    expect(query.mock.calls[0][1]).toEqual([repositoryId, null, "", null, null, 21]);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain("job.status = 'succeeded'");
    expect(sql).toContain("ORDER BY job.finished_at DESC, job.id DESC");
    expect(sql).toContain("bool_or(strpos(relative_path, '/') > 0)");
    expect(sql).toContain("name COLLATE \"C\"");
    expect(sql).toContain("> ($4::integer, $5::text COLLATE \"C\")");
    expect(sql).not.toMatch(/\bcontent_sha256\b/i);
    expect(sql).not.toMatch(/\bfile\.content\b/i);
    expect(sql).not.toContain("SELECT *");
  });

  it("binds explicit successful snapshots and derives the next cursor from the last emitted child", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [
      row({ childName: "folder", childIsDirectory: true, childPath: "folder" }),
      row({ childName: "alpha.ts", childIsDirectory: false, childFileId: "123e4567-e89b-12d3-a456-426614174002", childPath: "alpha.ts", fileType: "source", sizeBytes: "12", isEntryPoint: false }),
      row({ childName: "extra.ts", childIsDirectory: false, childFileId: "123e4567-e89b-12d3-a456-426614174003", childPath: "extra.ts", fileType: "source", sizeBytes: "5", isEntryPoint: false }),
    ] });
    const result = await getRepositoryFileTreePage({ repositoryId, path: "src", snapshotId, limit: 2, cursor: null }, { query } as never);
    expect(query.mock.calls[0][1]).toEqual([repositoryId, snapshotId, "src", null, null, 3]);
    expect(result.kind).toBe("page");
    if (result.kind !== "page") return;
    expect(result.children.map((child) => child.name)).toEqual(["folder", "alpha.ts"]);
    expect(decodeFileTreeCursor(result.nextCursor!, { repositoryId, snapshotId, path: "src" }))
      .toMatchObject({ type: "file", name: "alpha.ts" });
  });

  it("distinguishes missing repositories, snapshots, directories, no snapshots, and successful empty snapshots", async () => {
    const query = vi.fn();
    query.mockResolvedValueOnce({ rows: [] });
    await expect(getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: null, limit: 20, cursor: null }, { query } as never))
      .resolves.toEqual({ kind: "repository_not_found" });
    query.mockResolvedValueOnce({ rows: [row({ snapshotId: null, commitSha: null, finishedAt: null, fileCount: null })] });
    await expect(getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: null, limit: 20, cursor: null }, { query } as never))
      .resolves.toMatchObject({ kind: "page", snapshot: null, children: [] });
    query.mockResolvedValueOnce({ rows: [row({ snapshotId: null, commitSha: null, finishedAt: null, fileCount: null })] });
    await expect(getRepositoryFileTreePage({ repositoryId, path: "", snapshotId, limit: 20, cursor: null }, { query } as never))
      .resolves.toEqual({ kind: "snapshot_not_found" });
    query.mockResolvedValueOnce({ rows: [row({ directoryExists: false })] });
    await expect(getRepositoryFileTreePage({ repositoryId, path: "missing", snapshotId: null, limit: 20, cursor: null }, { query } as never))
      .resolves.toEqual({ kind: "directory_not_found" });
    query.mockResolvedValueOnce({ rows: [row({ childName: null, childIsDirectory: null })] });
    await expect(getRepositoryFileTreePage({ repositoryId, path: "", snapshotId: null, limit: 20, cursor: null }, { query } as never))
      .resolves.toMatchObject({ kind: "page", snapshot: { id: snapshotId }, children: [], nextCursor: null });
  });
});
