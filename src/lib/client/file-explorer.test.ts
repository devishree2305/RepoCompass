import { describe, expect, it, vi } from "vitest";
import {
  copySourceText,
  createFileExplorerController,
  fetchFileTreePage,
  fetchSnapshotFileContent,
  mergeTreeChildren,
  successfulSnapshotChoices,
  type FileContent,
  type FileTreePage,
} from "./file-explorer";
import type { ClientIndexingJob } from "./repositories";

const repositoryId = "123e4567-e89b-42d3-a456-426614174000";
const snapshotOne = "123e4567-e89b-42d3-a456-426614174001";
const snapshotTwo = "123e4567-e89b-42d3-a456-426614174002";
const fileOne = "123e4567-e89b-42d3-a456-426614174003";
const fileTwo = "123e4567-e89b-42d3-a456-426614174004";

function snapshot(id = snapshotOne) {
  return { id, commitSha: id.slice(0, 8), finishedAt: "2026-12-07T10:00:00.000000Z", fileCount: 3 };
}

function file(fileId = fileOne, path = "src/index.ts") {
  return { type: "file" as const, fileId, name: path.split("/").at(-1)!, path, extension: ".ts", fileType: "source" as const, language: "TypeScript", sizeBytes: 13, isEntryPoint: true };
}

function page(path: string, children: FileTreePage["children"], nextCursor: string | null = null, snapshotId = snapshotOne): FileTreePage {
  return { repositoryId, snapshot: snapshot(snapshotId), path, children, nextCursor };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function tick() { await new Promise((resolve) => setTimeout(resolve, 0)); }

describe("snapshot-pinned file explorer client", () => {
  it("requests root, expanded directories, pages, and source using the resolved snapshot", async () => {
    const fetchTree = vi.fn(async (_repo: string, snap: string | null, path: string, cursor: string | null) => {
      if (path === "") return { ok: true as const, value: page("", [
        { type: "directory" as const, name: "src", path: "src", hasChildren: true },
        { type: "directory" as const, name: "docs", path: "docs", hasChildren: true },
      ], "root-next") };
      if (path === "src" && cursor === null) return { ok: true as const, value: page(path, [file()], "src-next") };
      if (path === "src") return { ok: true as const, value: page(path, [file(), file(fileTwo, "src/util.ts")]) };
      return { ok: true as const, value: page(path, [file(fileTwo, "docs/readme.md")]) };
    });
    const content = { repositoryId, snapshot: snapshot(), file: { ...file(), content: "const café = 1;" } } satisfies FileContent;
    const fetchContent = vi.fn(async () => ({ ok: true as const, value: content }));
    let state!: ReturnType<typeof createFileExplorerController>["getState"] extends () => infer S ? S : never;
    const controller = createFileExplorerController({ repositoryId, fetchTree, fetchContent, onChange: (next) => { state = next; } });

    controller.start();
    await tick();
    expect(state.snapshot?.id).toBe(snapshotOne);
    controller.toggleDirectory("src");
    controller.toggleDirectory("docs");
    await tick();
    expect(fetchTree).toHaveBeenCalledWith(repositoryId, snapshotOne, "src", null, expect.any(AbortSignal));
    expect(fetchTree).toHaveBeenCalledWith(repositoryId, snapshotOne, "docs", null, expect.any(AbortSignal));

    controller.loadMore("src");
    await tick();
    expect(state.directories.src.children.map((child) => child.path)).toEqual(["src/index.ts", "src/util.ts"]);
    controller.selectFile(file());
    await tick();
    expect(fetchContent).toHaveBeenCalledWith(repositoryId, fileOne, snapshotOne, expect.any(AbortSignal));
    expect(state.content.value?.file.content).toBe("const café = 1;");
    controller.dispose();
  });

  it("prevents overlapping requests for a directory and deduplicates children", async () => {
    const pending = deferred<{ ok: true; value: FileTreePage }>();
    const fetchTree = vi.fn((_repo: string, _snap: string | null, path: string, cursor: string | null) => path === ""
      ? Promise.resolve({ ok: true as const, value: page("", [{ type: "directory" as const, name: "src", path: "src", hasChildren: true }]) })
      : cursor === null
        ? Promise.resolve({ ok: true as const, value: page("src", [file()], "src-next") })
        : pending.promise);
    let state!: ReturnType<typeof createFileExplorerController>["getState"] extends () => infer S ? S : never;
    const controller = createFileExplorerController({ repositoryId, fetchTree, onChange: (next) => { state = next; } });
    controller.start();
    await tick();
    controller.toggleDirectory("src");
    await tick();
    controller.loadMore("src");
    controller.loadMore("src");
    expect(fetchTree).toHaveBeenCalledTimes(3);
    pending.resolve({ ok: true, value: page("src", [file(), file(fileTwo, "src/other.ts")]) });
    await tick();
    expect(state.directories.src.children).toHaveLength(2);
    expect(mergeTreeChildren([file()], [file(), file(fileTwo, "src/other.ts")]).map((child) => child.path))
      .toEqual(["src/index.ts", "src/other.ts"]);
    controller.dispose();
  });

  it("stops a cursor cycle without duplicating or reloading children forever", async () => {
    let state!: ReturnType<typeof createFileExplorerController>["getState"] extends () => infer S ? S : never;
    const fetchTree = vi.fn(async (_repo: string, _snap: string | null, path: string, cursor: string | null) => ({
      ok: true as const,
      value: page(path, cursor ? [file(fileTwo, "other.ts")] : [file(fileOne, "README.md")], "cursor-one"),
    }));
    const controller = createFileExplorerController({ repositoryId, fetchTree, onChange: (next) => { state = next; } });
    controller.start();
    await tick();
    controller.loadMore("");
    await tick();
    expect(state.phase).toBe("ready");
    expect(state.directories[""].children.map((child) => child.path)).toEqual(["README.md"]);
    expect(state.directories[""].error).toBe("The repository file tree could not advance this page.");
    expect(fetchTree).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("keeps pagination cursors independent for sibling directories", async () => {
    const fetchTree = vi.fn(async (_repo: string, _snap: string | null, path: string, cursor: string | null) => {
      if (!path) return { ok: true as const, value: page("", [
        { type: "directory" as const, name: "a", path: "a", hasChildren: true },
        { type: "directory" as const, name: "b", path: "b", hasChildren: true },
      ]) };
      if (path === "a" && !cursor) return { ok: true as const, value: page(path, [file(fileOne, "a/one.ts")], "cursor-a") };
      if (path === "b" && !cursor) return { ok: true as const, value: page(path, [file(fileTwo, "b/one.ts")], "cursor-b") };
      return { ok: true as const, value: page(path, [file(fileOne, `${path}/two.ts`)]) };
    });
    let state!: ReturnType<typeof createFileExplorerController>["getState"] extends () => infer S ? S : never;
    const controller = createFileExplorerController({ repositoryId, fetchTree, onChange: (next) => { state = next; } });
    controller.start();
    await tick();
    controller.toggleDirectory("a");
    controller.toggleDirectory("b");
    await tick();
    expect(state.directories.a.nextCursor).toBe("cursor-a");
    expect(state.directories.b.nextCursor).toBe("cursor-b");
    controller.loadMore("a");
    await tick();
    expect(state.directories.a.children.map((child) => child.path)).toEqual(["a/one.ts", "a/two.ts"]);
    expect(state.directories.b.nextCursor).toBe("cursor-b");
    expect(fetchTree).toHaveBeenCalledWith(repositoryId, snapshotOne, "a", "cursor-a", expect.any(AbortSignal));
    expect(fetchTree).not.toHaveBeenCalledWith(repositoryId, snapshotOne, "b", "cursor-a", expect.any(AbortSignal));
    controller.dispose();
  });

  it("aborts obsolete directory requests and never mixes results after snapshot switch", async () => {
    const delayed = deferred<{ ok: true; value: FileTreePage }>();
    let signal: AbortSignal | undefined;
    const fetchTree = vi.fn((_repo: string, snap: string | null, path: string, _cursor: string | null, requestSignal: AbortSignal) => {
      if (path === "") return Promise.resolve({ ok: true as const, value: page("", [{ type: "directory" as const, name: "src", path: "src", hasChildren: true }], null, snap ?? snapshotOne) });
      if (snap === snapshotOne) { signal = requestSignal; return delayed.promise; }
      return Promise.resolve({ ok: true as const, value: page(path, [file(fileTwo, "src/new.ts")], null, snapshotTwo) });
    });
    let state!: ReturnType<typeof createFileExplorerController>["getState"] extends () => infer S ? S : never;
    const controller = createFileExplorerController({ repositoryId, fetchTree, onChange: (next) => { state = next; } });
    controller.start();
    await tick();
    controller.toggleDirectory("src");
    controller.switchSnapshot(snapshotTwo);
    await tick();
    expect(signal?.aborted).toBe(true);
    delayed.resolve({ ok: true, value: page("src", [file()], null, snapshotOne) });
    await tick();
    expect(state.snapshot?.id).toBe(snapshotTwo);
    expect(state.directories.src).toBeUndefined();
    controller.toggleDirectory("src");
    await tick();
    expect(state.directories.src.children.map((child) => child.path)).toEqual(["src/new.ts"]);
    expect(state.selectedFile).toBeNull();
    controller.dispose();
  });

  it("aborts a previous file selection and ignores its late content", async () => {
    const slow = deferred<{ ok: true; value: FileContent }>();
    let oldSignal: AbortSignal | undefined;
    const fetchContent = vi.fn<typeof fetchSnapshotFileContent>(async (_repo, id) => {
      if (id === fileOne) return slow.promise;
      return Promise.resolve({ ok: true as const, value: { repositoryId, snapshot: snapshot(), file: { ...file(fileTwo, "src/other.ts"), content: "new" } } });
    });
    let state!: ReturnType<typeof createFileExplorerController>["getState"] extends () => infer S ? S : never;
    const controller = createFileExplorerController({
      repositoryId,
      fetchTree: async () => ({ ok: true, value: page("", []) }),
      fetchContent: (repo, id, snap, signal) => {
        if (id === fileOne) { oldSignal = signal; return new Promise((resolve) => { void slow.promise.then(resolve); }); }
        return fetchContent(repo, id, snap, signal) as never;
      },
      onChange: (next) => { state = next; },
    });
    controller.start();
    await tick();
    controller.selectFile(file());
    controller.selectFile(file(fileTwo, "src/other.ts"));
    await tick();
    expect(oldSignal?.aborted).toBe(true);
    slow.resolve({ ok: true, value: { repositoryId, snapshot: snapshot(), file: { ...file(), content: "old" } } });
    await tick();
    expect(state.selectedFile?.fileId).toBe(fileTwo);
    expect(state.content.value?.file.content).toBe("new");
    controller.dispose();
  });

  it("distinguishes no successful snapshot and retries a failed directory request", async () => {
    let state!: ReturnType<typeof createFileExplorerController>["getState"] extends () => infer S ? S : never;
    const noSnapshot = createFileExplorerController({
      repositoryId,
      fetchTree: async () => ({ ok: true, value: { repositoryId, snapshot: null, path: "", children: [], nextCursor: null } }),
      onChange: (next) => { state = next; },
    });
    noSnapshot.start();
    await tick();
    expect(state.phase).toBe("no_snapshot");
    noSnapshot.dispose();

    let attempt = 0;
    const retrying = createFileExplorerController({
      repositoryId,
      fetchTree: async (_repo, _snap, path) => {
        if (path === "") return { ok: true, value: page("", [{ type: "directory", name: "src", path: "src", hasChildren: true }]) };
        attempt += 1;
        return attempt === 1 ? { ok: false, code: "service_unavailable", message: "Temporary service error." } : { ok: true, value: page(path, [file()]) };
      },
      onChange: (next) => { state = next; },
    });
    retrying.start();
    await tick();
    retrying.toggleDirectory("src");
    await tick();
    expect(state.directories.src.error).toBeTruthy();
    retrying.retryDirectory("src");
    await tick();
    expect(state.directories.src.children).toHaveLength(1);
    expect(state.directories.src.error).toBeNull();
    retrying.dispose();
  });

  it("pins each tree page in the request URL and validates file content without interpreting it", async () => {
    const treeFetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(page("src", [{ ...file(), contentHash: "unexpected" } as FileTreePage["children"][number]], "cursor-next"))));
    const treeResult = await fetchFileTreePage(repositoryId, snapshotOne, "src", "opaque+cursor", new AbortController().signal, treeFetcher);
    expect(treeResult.ok).toBe(true);
    if (treeResult.ok) expect(treeResult.value.children[0]).not.toHaveProperty("contentHash");
    const treeUrl = new URL(String(treeFetcher.mock.calls[0][0]), "https://repocompass.test");
    expect(treeUrl.searchParams.get("snapshotId")).toBe(snapshotOne);
    expect(treeUrl.searchParams.get("path")).toBe("src");
    expect(treeUrl.searchParams.get("cursor")).toBe("opaque+cursor");
    expect(treeFetcher.mock.calls[0][1]).toMatchObject({ cache: "no-store", signal: expect.any(AbortSignal) });

    const malformedTree = { ...page("src", []), children: [{ type: "file", fileId: fileOne, name: "src/escape.ts", path: "src/src/escape.ts", extension: ".ts", fileType: "source", language: "TypeScript", sizeBytes: 0, isEntryPoint: false }] };
    const rejectedTree = await fetchFileTreePage(repositoryId, snapshotOne, "src", null, new AbortController().signal,
      vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(malformedTree))));
    expect(rejectedTree).toMatchObject({ ok: false, code: "invalid_response" });

    const source = "<script>run()</script>\n\tcafé 🌍";
    const body = { repositoryId, snapshot: snapshot(), file: { id: fileOne, path: "src/index.ts", language: "TypeScript", extension: ".ts", fileType: "source", sizeBytes: new TextEncoder().encode(source).length, isEntryPoint: true, content: source, contentHash: "unexpected", internalDiagnostic: "unexpected" } };
    const contentFetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body)));
    const contentResult = await fetchSnapshotFileContent(repositoryId, fileOne, snapshotOne, new AbortController().signal, contentFetcher);
    expect(contentResult).toMatchObject({ ok: true, value: { snapshot: { id: snapshotOne }, file: { content: source } } });
    if (contentResult.ok) {
      expect(contentResult.value.file.fileId).toBe(fileOne);
      expect(contentResult.value.file).not.toHaveProperty("contentHash");
      expect(contentResult.value.file).not.toHaveProperty("internalDiagnostic");
    }
    expect(String(contentFetcher.mock.calls[0][0])).toContain(`snapshotId=${snapshotOne}`);
  });

  it("preserves empty source content and rejects a mismatched snapshot response", async () => {
    const empty = { repositoryId, snapshot: snapshot(), file: { id: fileOne, path: "empty.ts", language: "TypeScript", extension: ".ts", fileType: "source", sizeBytes: 0, isEntryPoint: false, content: "" } };
    const result = await fetchSnapshotFileContent(repositoryId, fileOne, snapshotOne, new AbortController().signal, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(empty))));
    expect(result).toMatchObject({ ok: true, value: { file: { content: "", sizeBytes: 0 } } });
    const mismatch = await fetchSnapshotFileContent(repositoryId, fileOne, snapshotOne, new AbortController().signal, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ ...empty, snapshot: snapshot(snapshotTwo) }))));
    expect(mismatch).toMatchObject({ ok: false, code: "invalid_response" });
  });

  it("provides only successful snapshot choices and copies exact source text safely", async () => {
    const jobs: ClientIndexingJob[] = [
      { id: snapshotOne, repositoryId, status: "succeeded", requestedRef: null, commitSha: "a", createdAt: "now", startedAt: "now", finishedAt: "now", filesTotal: 1, filesProcessed: 1, progressPercent: 100, error: null },
      { id: snapshotTwo, repositoryId, status: "failed", requestedRef: null, commitSha: "b", createdAt: "now", startedAt: "now", finishedAt: "now", filesTotal: 1, filesProcessed: 0, progressPercent: 0, error: null },
    ];
    expect(successfulSnapshotChoices(jobs).map((choice) => choice.id)).toEqual([snapshotOne]);
    const writeText = vi.fn(async () => undefined);
    const source = "  café\n";
    expect(await copySourceText(source, { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledWith(source);
    expect(await copySourceText(source, { writeText: vi.fn(async () => { throw new Error("clipboard denied"); }) })).toBe(false);
  });
});
