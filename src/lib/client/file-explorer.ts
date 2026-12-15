import type { ClientApiResult, ClientIndexingJob } from "./repositories";

export const FILE_TREE_PAGE_SIZE = 20;
export const MAX_HIGHLIGHTED_SOURCE_BYTES = 64 * 1024;
export const MAX_NUMBERED_SOURCE_LINES = 5_000;

export interface SnapshotSummary {
  id: string;
  commitSha: string | null;
  finishedAt: string;
  fileCount: number;
}

export interface DirectoryNode {
  type: "directory";
  name: string;
  path: string;
  hasChildren: boolean;
}

export interface FileNode {
  type: "file";
  fileId: string;
  name: string;
  path: string;
  extension: string | null;
  fileType: "source" | "config" | "documentation" | "other";
  language: string | null;
  sizeBytes: number;
  isEntryPoint: boolean;
}

export type FileTreeNode = DirectoryNode | FileNode;

export interface FileTreePage {
  repositoryId: string;
  snapshot: SnapshotSummary | null;
  path: string;
  children: FileTreeNode[];
  nextCursor: string | null;
}

export interface FileContent {
  repositoryId: string;
  snapshot: SnapshotSummary;
  file: FileNode & { content: string };
}

export interface PinnedFile {
  repositoryId: string;
  snapshotId: string;
  fileId: string;
  path: string;
}

export interface DirectoryState {
  expanded: boolean;
  children: FileTreeNode[];
  nextCursor: string | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  retryCursor: string | null;
}

export interface ExplorerState {
  phase: "loading" | "ready" | "no_snapshot" | "error";
  snapshot: SnapshotSummary | null;
  directories: Record<string, DirectoryState>;
  selectedFile: FileNode | null;
  content: { phase: "idle" | "loading" | "ready" | "error"; value: FileContent | null; message: string | null };
  error: string | null;
}

export type ExplorerApiResult<T> = ClientApiResult<T>;

const SAFE_ERRORS: Record<string, string> = {
  invalid_request: "The file request is invalid.",
  not_found: "This directory, snapshot, or file is not available.",
  service_unavailable: "Repository files are temporarily unavailable. Please retry.",
};

export async function fetchFileTreePage(
  repositoryId: string,
  snapshotId: string | null,
  path: string,
  cursor: string | null,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ExplorerApiResult<FileTreePage>> {
  const query = new URLSearchParams({ limit: String(FILE_TREE_PAGE_SIZE) });
  if (snapshotId) query.set("snapshotId", snapshotId);
  if (path) query.set("path", path);
  if (cursor) query.set("cursor", cursor);
  try {
    const response = await fetcher(`/api/repositories/${encodeURIComponent(repositoryId)}/files/tree?${query}`, {
      signal,
      cache: "no-store",
    });
    if (!response.ok) return await readSafeError(response, "The repository file tree could not be loaded.");
    const value: unknown = await response.json();
    if (!isRecord(value) || !sameUuid(value.repositoryId, repositoryId) || value.path !== path ||
        !(value.nextCursor === null || (typeof value.nextCursor === "string" && value.nextCursor.length <= 2_048)) ||
        !Array.isArray(value.children) || !value.children.every((child) => isFileTreeNode(child, path)) ||
        !(value.snapshot === null || isSnapshotSummary(value.snapshot))) {
      return invalidResponse("The repository file tree response was invalid.");
    }
    return {
      ok: true,
      value: {
        repositoryId: value.repositoryId,
        snapshot: value.snapshot === null ? null : toSnapshotSummary(value.snapshot),
        path: value.path,
        children: value.children.map((child) => toFileTreeNode(child)),
        nextCursor: value.nextCursor,
      },
    };
  } catch {
    if (signal.aborted) return { ok: false, code: "aborted", message: "Request cancelled." };
    return { ok: false, code: "network_error", message: "The repository file tree could not be loaded. Check your connection and retry." };
  }
}

export async function fetchSnapshotFileContent(
  repositoryId: string,
  fileId: string,
  snapshotId: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ExplorerApiResult<FileContent>> {
  const query = new URLSearchParams({ snapshotId });
  try {
    const response = await fetcher(
      `/api/repositories/${encodeURIComponent(repositoryId)}/files/${encodeURIComponent(fileId)}?${query}`,
      { signal, cache: "no-store" },
    );
    if (!response.ok) return await readSafeError(response, "This file's content is unavailable.");
    const value: unknown = await response.json();
    if (!isRecord(value) || !sameUuid(value.repositoryId, repositoryId) || !isSnapshotSummary(value.snapshot) ||
        !sameUuid(value.snapshot.id, snapshotId) || !isRecord(value.file) || !sameUuid(value.file.id, fileId) ||
        typeof value.file.content !== "string" || !isFileMetadata(value.file)) {
      return invalidResponse("The file content response was invalid.");
    }
    const file = value.file as unknown as FileNode & { content: string };
    if (new TextEncoder().encode(file.content).length !== file.sizeBytes) {
      return invalidResponse("The file content response was invalid.");
    }
    return {
      ok: true,
      value: {
        repositoryId: value.repositoryId as string,
        snapshot: value.snapshot,
        file: {
          type: "file",
          fileId: value.file.id as string,
          name: basename(value.file.path),
          path: file.path,
          extension: file.extension,
          fileType: file.fileType,
          language: file.language,
          sizeBytes: file.sizeBytes,
          isEntryPoint: file.isEntryPoint,
          content: file.content,
        },
      },
    };
  } catch {
    if (signal.aborted) return { ok: false, code: "aborted", message: "Request cancelled." };
    return { ok: false, code: "network_error", message: "File content could not be loaded. Check your connection and retry." };
  }
}

export function mergeTreeChildren(existing: FileTreeNode[], incoming: FileTreeNode[]): FileTreeNode[] {
  const seen = new Set(existing.map((node) => `${node.type}:${node.path}`));
  const result = [...existing];
  for (const node of incoming) {
    const key = `${node.type}:${node.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(node);
    }
  }
  return result;
}

export function successfulSnapshotChoices(jobs: ClientIndexingJob[]): SnapshotSummary[] {
  return jobs.filter((job) => job.status === "succeeded" && job.finishedAt !== null).map((job) => ({
    id: job.id,
    commitSha: job.commitSha,
    finishedAt: job.finishedAt!,
    fileCount: job.filesTotal ?? job.filesProcessed,
  }));
}

export interface ExplorerControllerOptions {
  repositoryId: string;
  initialSnapshotId?: string | null;
  fetchTree?: typeof fetchFileTreePage;
  fetchContent?: typeof fetchSnapshotFileContent;
  onChange(state: ExplorerState): void;
}

/** Coordinates snapshot-pinned tree and content requests, with cancellation per directory/file. */
export function createFileExplorerController(options: ExplorerControllerOptions) {
  let requestedSnapshotId = options.initialSnapshotId?.toLowerCase() ?? null;
  let pinnedSnapshotId: string | null = null;
  let generation = 0;
  let disposed = false;
  const directoryControllers = new Map<string, AbortController>();
  const seenCursors = new Map<string, Set<string>>();
  let contentController: AbortController | null = null;
  let state = initialExplorerState();
  const fetchTree = options.fetchTree ?? fetchFileTreePage;
  const fetchContent = options.fetchContent ?? fetchSnapshotFileContent;

  const publish = () => {
    if (!disposed) options.onChange(state);
  };

  function setDirectory(path: string, update: Partial<DirectoryState>) {
    const current = state.directories[path] ?? emptyDirectoryState(path === "");
    state = { ...state, directories: { ...state.directories, [path]: { ...current, ...update } } };
    publish();
  }

  function abortRequests() {
    for (const controller of directoryControllers.values()) controller.abort();
    directoryControllers.clear();
    contentController?.abort();
    contentController = null;
  }

  async function requestDirectory(path: string, cursor: string | null) {
    const current = state.directories[path] ?? emptyDirectoryState(path === "");
    if (disposed || current.loading || (path !== "" && !pinnedSnapshotId)) return;
    const requestGeneration = generation;
    const controller = new AbortController();
    directoryControllers.set(path, controller);
    if (cursor) {
      const seen = seenCursors.get(path) ?? new Set<string>();
      seen.add(cursor);
      seenCursors.set(path, seen);
    }
    setDirectory(path, { expanded: true, loading: true, error: null, retryCursor: cursor });
    let result: ExplorerApiResult<FileTreePage>;
    try {
      result = await fetchTree(options.repositoryId, pinnedSnapshotId ?? requestedSnapshotId, path, cursor, controller.signal);
    } catch {
      result = { ok: false, code: "network_error", message: "The repository file tree could not be loaded. Check your connection and retry." };
    }
    if (disposed || controller.signal.aborted || generation !== requestGeneration || directoryControllers.get(path) !== controller) return;
    directoryControllers.delete(path);

    if (!result.ok) {
      if (result.code === "aborted") return;
      if (path === "" && cursor === null) {
        state = { ...state, phase: "error", error: result.message };
        setDirectory(path, { loading: false, error: result.message });
      } else {
        setDirectory(path, { loading: false, error: result.message });
      }
      return;
    }

    const page = result.value;
    const seen = seenCursors.get(path) ?? new Set<string>();
    if (page.path !== path || (page.nextCursor !== null && seen.has(page.nextCursor))) {
      const message = "The repository file tree could not advance this page.";
      if (path === "" && cursor === null) state = { ...state, phase: "error", error: message };
      setDirectory(path, { loading: false, error: message });
      return;
    }
    if (path === "" && page.snapshot === null) {
      if (requestedSnapshotId !== null) {
        const message = "This successful snapshot is not available.";
        state = { ...state, phase: "error", error: message };
        setDirectory(path, { loading: false, error: message });
        return;
      }
      pinnedSnapshotId = null;
      state = { ...state, phase: "no_snapshot", snapshot: null, error: null };
      setDirectory(path, { loading: false, loaded: true, children: [], nextCursor: null, error: null });
      return;
    }
    if (!page.snapshot || (pinnedSnapshotId && !sameUuid(page.snapshot.id, pinnedSnapshotId)) ||
        (requestedSnapshotId && !sameUuid(page.snapshot.id, requestedSnapshotId))) {
      const message = "The repository returned data for a different snapshot.";
      if (path === "") state = { ...state, phase: "error", error: message };
      setDirectory(path, { loading: false, error: message });
      return;
    }
    if (path === "") pinnedSnapshotId = page.snapshot.id;
    if (page.nextCursor) seen.add(page.nextCursor);
    seenCursors.set(path, seen);
    const latestDirectory = state.directories[path] ?? emptyDirectoryState(path === "");
    state = {
      ...state,
      phase: "ready",
      snapshot: page.snapshot,
      error: null,
      directories: {
        ...state.directories,
        [path]: {
          ...latestDirectory,
          expanded: true,
          children: cursor ? mergeTreeChildren(latestDirectory.children, page.children) : mergeTreeChildren([], page.children),
          nextCursor: page.nextCursor,
          loaded: true,
          loading: false,
          error: null,
          retryCursor: null,
        },
      },
    };
    publish();
  }

  function reset(snapshotId: string | null) {
    abortRequests();
    generation += 1;
    requestedSnapshotId = snapshotId?.toLowerCase() ?? null;
    pinnedSnapshotId = null;
    seenCursors.clear();
    state = initialExplorerState();
    publish();
    void requestDirectory("", null);
  }

  async function readPinnedFile(pin: PinnedFile, signal: AbortSignal): Promise<ExplorerApiResult<FileContent>> {
    const aborted = { ok: false, code: "aborted", message: "Request cancelled." } as const;
    if (disposed || signal.aborted) return aborted;
    if (!pinnedSnapshotId || !sameUuid(pin.snapshotId, pinnedSnapshotId) ||
        !sameUuid(pin.repositoryId, options.repositoryId) || !isUuid(pin.fileId) || !isSafeRelativePath(pin.path)) {
      return { ok: false, code: "invalid_request", message: "This file is not part of the selected snapshot." };
    }

    const requestGeneration = generation;
    try {
      const result = await fetchContent(options.repositoryId, pin.fileId, pinnedSnapshotId, signal);
      if (disposed || signal.aborted || generation !== requestGeneration) return aborted;
      if (!result.ok) return result;
      if (!sameUuid(result.value.repositoryId, pin.repositoryId) || !sameUuid(result.value.snapshot.id, pin.snapshotId) ||
          !sameUuid(result.value.file.fileId, pin.fileId) || result.value.file.path !== pin.path) {
        return { ok: false, code: "invalid_response", message: "This file is not part of the selected snapshot." };
      }
      return result;
    } catch {
      if (disposed || signal.aborted || generation !== requestGeneration) return aborted;
      return { ok: false, code: "network_error", message: "File content could not be loaded. Please retry." };
    }
  }

  return {
    getState: () => state,
    start() { reset(requestedSnapshotId); },
    toggleDirectory(path: string) {
      const current = state.directories[path] ?? emptyDirectoryState(false);
      if (current.expanded) {
        directoryControllers.get(path)?.abort();
        directoryControllers.delete(path);
        setDirectory(path, { expanded: false, loading: false });
      } else if (current.loaded) {
        setDirectory(path, { expanded: true });
      } else {
        void requestDirectory(path, null);
      }
    },
    loadMore(path: string) {
      const current = state.directories[path];
      if (current?.nextCursor && !current.loading) void requestDirectory(path, current.nextCursor);
    },
    retryDirectory(path: string) {
      const current = state.directories[path];
      if (current?.error && !current.loading) void requestDirectory(path, current.retryCursor);
    },
    retryRoot() { if (!state.directories[""]?.loading) reset(requestedSnapshotId); },
    selectFile(file: FileNode) {
      const snapshotId = pinnedSnapshotId;
      if (!snapshotId || disposed) return;
      if (state.selectedFile?.fileId === file.fileId &&
          (state.content.phase === "ready" || state.content.phase === "loading")) return;
      contentController?.abort();
      const controller = new AbortController();
      contentController = controller;
      const requestGeneration = generation;
      state = { ...state, selectedFile: file, content: { phase: "loading", value: null, message: null } };
      publish();
      void fetchContent(options.repositoryId, file.fileId, snapshotId, controller.signal).then((result) => {
        if (disposed || controller.signal.aborted || generation !== requestGeneration || contentController !== controller) return;
        contentController = null;
        if (!result.ok || !sameUuid(result.value.snapshot.id, snapshotId) || result.value.file.fileId !== file.fileId) {
          state = { ...state, content: { phase: "error", value: null, message: result.ok ? "This file is not part of the selected snapshot." : result.message } };
        } else {
          state = { ...state, content: { phase: "ready", value: result.value, message: null } };
        }
        publish();
      }).catch(() => {
        if (disposed || controller.signal.aborted || generation !== requestGeneration || contentController !== controller) return;
        contentController = null;
        state = { ...state, content: { phase: "error", value: null, message: "File content could not be loaded. Please retry." } };
        publish();
      });
    },
    readPinnedFile,
    selectFileById(fileId: string, expectedPath: string) {
      const snapshotId = pinnedSnapshotId;
      if (!snapshotId || disposed || !isUuid(fileId) || !isSafeRepoPath(expectedPath)) return;
      contentController?.abort();
      const controller = new AbortController();
      contentController = controller;
      state = { ...state, selectedFile: null, content: { phase: "loading", value: null, message: null } };
      publish();
      const pin = { repositoryId: options.repositoryId, snapshotId, fileId, path: expectedPath };
      void readPinnedFile(pin, controller.signal).then((result) => {
        if (disposed || controller.signal.aborted || contentController !== controller) return;
        contentController = null;
        if (!result.ok) {
          state = { ...state, content: { phase: "error", value: null, message: result.message } };
        } else {
          const file = { ...result.value.file, type: "file" as const, name: basename(result.value.file.path) };
          state = { ...state, selectedFile: file, content: { phase: "ready", value: result.value, message: null } };
        }
        publish();
      });
    },
    clearSelection() {
      contentController?.abort();
      contentController = null;
      state = { ...state, selectedFile: null, content: { phase: "idle", value: null, message: null } };
      publish();
    },
    switchSnapshot(snapshotId: string | null) { reset(snapshotId); },
    dispose() {
      disposed = true;
      generation += 1;
      abortRequests();
    },
  };
}

export async function copySourceText(
  content: string,
  clipboard: Pick<Clipboard, "writeText">,
): Promise<boolean> {
  try {
    await clipboard.writeText(content);
    return true;
  } catch {
    return false;
  }
}

export function initialExplorerState(): ExplorerState {
  return {
    phase: "loading",
    snapshot: null,
    directories: { "": emptyDirectoryState(true) },
    selectedFile: null,
    content: { phase: "idle", value: null, message: null },
    error: null,
  };
}

function emptyDirectoryState(expanded: boolean): DirectoryState {
  return { expanded, children: [], nextCursor: null, loaded: false, loading: false, error: null, retryCursor: null };
}

async function readSafeError(response: Response, fallback: string): Promise<ExplorerApiResult<never>> {
  let code: unknown;
  try {
    const value: unknown = await response.json();
    if (isRecord(value) && isRecord(value.error)) code = value.error.code;
  } catch { /* Treat malformed API error payloads as a generic failure. */ }
  const message = typeof code === "string" && SAFE_ERRORS[code] ? SAFE_ERRORS[code] : fallback;
  return { ok: false, code: typeof code === "string" ? code : "request_failed", message };
}

function invalidResponse(message: string): ExplorerApiResult<never> {
  return { ok: false, code: "invalid_response", message };
}

function isSnapshotSummary(value: unknown): value is SnapshotSummary {
  return isRecord(value) && isUuid(value.id) &&
    (typeof value.commitSha === "string" || value.commitSha === null) &&
    typeof value.finishedAt === "string" && typeof value.fileCount === "number" &&
    Number.isSafeInteger(value.fileCount) && value.fileCount >= 0;
}

function toSnapshotSummary(value: unknown): SnapshotSummary {
  const snapshot = value as SnapshotSummary;
  return { id: snapshot.id, commitSha: snapshot.commitSha, finishedAt: snapshot.finishedAt, fileCount: snapshot.fileCount };
}

function toFileTreeNode(value: unknown): FileTreeNode {
  const node = value as FileTreeNode;
  return node.type === "directory"
    ? { type: "directory", name: node.name, path: node.path, hasChildren: node.hasChildren }
    : {
        type: "file", fileId: node.fileId, name: node.name, path: node.path,
        extension: node.extension, fileType: node.fileType, language: node.language,
        sizeBytes: node.sizeBytes, isEntryPoint: node.isEntryPoint,
      };
}

function isFileTreeNode(value: unknown, parentPath: string): value is FileTreeNode {
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.path !== "string" ||
      value.name.includes("/") || !isSafeRelativePath(value.name) || !isSafeRelativePath(value.path) ||
      value.path !== (parentPath ? `${parentPath}/${value.name}` : value.name)) return false;
  if (value.type === "directory") return typeof value.hasChildren === "boolean";
  if (value.type !== "file") return false;
  return isUuid(value.fileId) && (typeof value.extension === "string" || value.extension === null) &&
    (value.fileType === "source" || value.fileType === "config" || value.fileType === "documentation" || value.fileType === "other") &&
    (typeof value.language === "string" || value.language === null) && Number.isSafeInteger(value.sizeBytes) &&
    Number(value.sizeBytes) >= 0 && typeof value.isEntryPoint === "boolean";
}

export function isSafeRelativePath(path: string): boolean {
  return path.length > 0 && path.length <= 1_024 && !path.startsWith("/") && !path.includes("\\") &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(path) && path.split("/").every((part, index) =>
      part !== "" && part !== "." && part !== ".." && !(index === 0 && /^[a-z]:/i.test(part)));
}

function isFileMetadata(value: Record<string, unknown>): boolean {
  return isUuid(value.id) && typeof value.path === "string" && isSafeRelativePath(value.path) &&
    (typeof value.language === "string" || value.language === null) &&
    (typeof value.extension === "string" || value.extension === null) &&
    (value.fileType === "source" || value.fileType === "config" || value.fileType === "documentation" || value.fileType === "other") &&
    typeof value.sizeBytes === "number" && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes >= 0 &&
    value.sizeBytes <= 256 * 1024 && typeof value.isEntryPoint === "boolean";
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function sameUuid(left: unknown, right: string): left is string {
  return isUuid(left) && left.toLowerCase() === right.toLowerCase();
}

function isSafeRepoPath(path: string): boolean {
  return path.length > 0 && path.length <= 1_024 && !path.startsWith("/") && !path.includes("\\") && !/^[A-Za-z]:/.test(path) &&
    !/[\u0000-\u001f\u007f]/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function basename(path: unknown): string {
  if (typeof path !== "string") return "";
  return path.split("/").at(-1) ?? "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
