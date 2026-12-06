import { describe, expect, it } from "vitest";
import {
  decodeFileTreeCursor,
  encodeFileTreeCursor,
  parseFileTreeQuery,
} from "./file-tree-cursor";

const repositoryId = "123e4567-e89b-12d3-a456-426614174000";
const snapshotId = "123e4567-e89b-12d3-a456-426614174001";

describe("snapshot-bound file tree query and cursor", () => {
  it("defaults to the root, latest snapshot, and twenty children", () => {
    expect(parseFileTreeQuery(new URLSearchParams(), repositoryId)).toEqual({
      ok: true,
      value: { path: "", snapshotId: null, limit: 20, cursor: null },
    });
  });

  it.each([
    "path=",
    "path=../secret",
    "path=a%2F..%2Fb",
    "path=%2Fetc%2Fpasswd",
    "path=a%5Cb",
    "path=a%00b",
    "path=a%2F%2Fb",
    "limit=0",
    "limit=51",
    "limit=01",
    "limit=1.5",
    "limit=100000",
    "extra=1",
    "path=one&path=two",
    "snapshotId=bad",
    "limit=10&limit=10",
  ])("rejects malformed query %s", (query) => {
    expect(parseFileTreeQuery(new URLSearchParams(query), repositoryId)).toEqual({ ok: false });
  });

  it("encodes a strict cursor bound to repository, snapshot, and directory", () => {
    const cursor = { repositoryId, snapshotId, path: "src/lib", type: "directory" as const, name: "api" };
    const encoded = encodeFileTreeCursor(cursor);
    expect(decodeFileTreeCursor(encoded, { repositoryId, snapshotId, path: "src/lib" })).toEqual(cursor);
    expect(parseFileTreeQuery(new URLSearchParams(`path=src%2Flib&snapshotId=${snapshotId}&cursor=${encoded}`), repositoryId))
      .toMatchObject({ ok: true, value: { cursor } });
    expect(parseFileTreeQuery(new URLSearchParams(`cursor=${encoded}`), repositoryId)).toEqual({ ok: false });
    expect(decodeFileTreeCursor(encoded, { repositoryId, snapshotId, path: "src" })).toBeNull();
    expect(decodeFileTreeCursor(encoded, { repositoryId: snapshotId, snapshotId, path: "src/lib" })).toBeNull();
    expect(decodeFileTreeCursor(encoded, { repositoryId, snapshotId: repositoryId, path: "src/lib" })).toBeNull();
  });

  it.each([
    "not-base64",
    Buffer.from(JSON.stringify({ v: 2, r: repositoryId, s: snapshotId, p: "", t: "file", n: "a.ts" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, r: repositoryId, s: snapshotId, p: "", t: "file", n: "../a.ts" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, r: repositoryId, s: snapshotId, p: "", t: "file", n: "a/b.ts" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, r: repositoryId, s: snapshotId, p: "", t: "other", n: "a.ts" })).toString("base64url"),
  ])("rejects malformed cursor %s", (cursor) => {
    expect(parseFileTreeQuery(new URLSearchParams(`snapshotId=${snapshotId}&cursor=${cursor}`), repositoryId))
      .toEqual({ ok: false });
  });
});
