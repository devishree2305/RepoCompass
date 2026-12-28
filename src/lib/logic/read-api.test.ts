import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleLogicRead } from "./read-api";
import { readLogicStatus, readPublishedLogicFile } from "./persistence";

vi.mock("./persistence", () => ({ readLogicStatus: vi.fn(), readPublishedLogicFile: vi.fn() }));
const repositoryId = "11111111-1111-4111-8111-111111111111";
const snapshotId = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const fileId = "44444444-4444-4444-8444-444444444444";
const query = `snapshotId=${snapshotId}&runId=${runId}&fileId=${fileId}`;
const request = (params: string) => new Request(`http://localhost/logic?${params}`);
const fn = (key: string, offset: number) => ({ definition: { id: key.repeat(64), declaration: { start: { offset } } }, coverage: "complete", reasons: [], graph: null });
function fixture(overrides: Record<string, unknown> = {}) {
  return { kind: "ok", value: { run: { id: runId }, file: { manifest: { fileId, relativePath: "a.ts", language: "typescript", contentSha256: "a".repeat(64) },
    coverage: "partial", reasons: ["syntax_error"], functions: [fn("b", 15), fn("a", 2)], springCoverage: null, springReasons: [], springEvidence: null, ...overrides } } } as unknown as Awaited<ReturnType<typeof readPublishedLogicFile>>;
}
beforeEach(() => { vi.resetAllMocks(); vi.stubEnv("REPOCOMPASS_LOGIC_PROFILE", "typescript"); });
afterEach(() => vi.unstubAllEnvs());

describe("scoped logic read API", () => {
  it("does not acquire database state while disabled", async () => {
    vi.stubEnv("REPOCOMPASS_LOGIC_PROFILE", "");
    expect((await handleLogicRead(request(query), repositoryId, "functions")).status).toBe(503);
    expect((await handleLogicRead(request(`snapshotId=${snapshotId}`), repositoryId, "status")).status).toBe(503);
    expect(readPublishedLogicFile).not.toHaveBeenCalled(); expect(readLogicStatus).not.toHaveBeenCalled();
  });
  it.each(["snapshotId=x", `${query}&limit=26`, `${query}&runId=${runId}`, `${query}&cursor=invalid`, `${query}&other=1`])("rejects invalid query %s", async params => {
    expect((await handleLogicRead(request(params), repositoryId, "functions")).status).toBe(400);
    expect(readPublishedLogicFile).not.toHaveBeenCalled();
  });
  it("uses bounded deterministic pages and scope-bound cursors", async () => {
    vi.mocked(readPublishedLogicFile).mockResolvedValue(fixture());
    const first = await (await handleLogicRead(request(`${query}&limit=1`), repositoryId, "functions")).json();
    expect(first.items[0].definition.id).toBe("a".repeat(64));
    expect(first.items[0].graph).toBeUndefined();
    const second = await (await handleLogicRead(request(`${query}&limit=1&cursor=${first.nextCursor}`), repositoryId, "functions")).json();
    expect(second.items[0].definition.id).toBe("b".repeat(64)); expect(second.nextCursor).toBeNull();
    expect((await handleLogicRead(request(`${query}&cursor=${first.nextCursor}`), snapshotId, "functions")).status).toBe(400);
  });
  it("returns explicit unsupported coverage, missing keys and sanitized unavailable errors", async () => {
    vi.mocked(readPublishedLogicFile).mockResolvedValue(fixture({ coverage: "unsupported", functions: [] }));
    expect(await (await handleLogicRead(request(query), repositoryId, "functions")).json()).toMatchObject({ coverage: "unsupported", items: [] });
    expect((await handleLogicRead(request(query), repositoryId, "graph", "a".repeat(64))).status).toBe(404);
    vi.mocked(readPublishedLogicFile).mockResolvedValue({ kind: "not_found" });
    expect((await handleLogicRead(request(query), repositoryId, "spring")).status).toBe(404);
    vi.mocked(readPublishedLogicFile).mockRejectedValue(new Error("private database detail"));
    expect(await (await handleLogicRead(request(query), repositoryId, "spring")).text()).not.toContain("private database detail");
  });
  it("retrieves a selected function and bounds Spring responses", async () => {
    vi.mocked(readPublishedLogicFile).mockResolvedValue(fixture({ springEvidence: { evidence: ["x"] } }));
    expect(await (await handleLogicRead(request(query), repositoryId, "graph", "a".repeat(64))).json()).toMatchObject({ function: { definition: { id: "a".repeat(64) } } });
    expect(await (await handleLogicRead(request(query), repositoryId, "spring")).json()).toMatchObject({ evidence: { evidence: ["x"] } });
    vi.mocked(readPublishedLogicFile).mockResolvedValue(fixture({ springEvidence: { evidence: ["x".repeat(65536)] } }));
    expect(await (await handleLogicRead(request(query), repositoryId, "spring")).json()).toMatchObject({ error: { code: "resource_limit" } });
  });
});
