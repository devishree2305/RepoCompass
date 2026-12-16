import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { readExplanationScope, withExplanationRead } from "./reads";

const inputs = {
  repositoryId: "00000000-0000-0000-0000-000000000001",
  snapshotId: "00000000-0000-0000-0000-000000000002",
  analysisRunId: "00000000-0000-0000-0000-000000000003",
  focusFileId: "00000000-0000-0000-0000-000000000004",
  question: "explain an indexed module",
};

function mockClient() {
  const query = vi.fn<(text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>(async () => ({ rows: [] }));
  const release = vi.fn<(discard?: boolean) => void>();
  const client = { query, release } as unknown as PoolClient;
  return { client, query, release, connect: vi.fn(async () => client) };
}

describe("bounded pinned explanation reads", () => {
  it("binds every scope pin and releases the read-only transaction before returning", async () => {
    const db = mockClient();
    const sha = "a".repeat(40);
    db.query.mockImplementation(async (text) => ({ rows: text.startsWith("WITH scope") ? [{
      repositoryId: inputs.repositoryId, snapshotId: inputs.snapshotId, analysisRunId: inputs.analysisRunId,
      commitSha: sha, analysisStatus: "partial", indexedFiles: 3, storedTextFiles: 2, analyzedFiles: 1, eligibleFiles: 2,
    }] : [] }));
    const result = await readExplanationScope(inputs, new AbortController().signal, db.connect);
    expect(result).toEqual({
      scope: { repositoryId: inputs.repositoryId, snapshotId: inputs.snapshotId, analysisRunId: inputs.analysisRunId, commitSha: sha },
      coverage: { indexedFiles: 3, storedTextFiles: 2, analysis: { status: "partial", analyzedFiles: 1, eligibleFiles: 2 } },
    });
    expect(db.query.mock.calls.map(([query]) => query)).toEqual([
      "BEGIN READ ONLY",
      "SELECT set_config('statement_timeout', $1, true)",
      expect.stringContaining("j.status = 'succeeded'"),
      "COMMIT",
    ]);
    expect(db.query.mock.calls[1][1]).toEqual(["750"]);
    expect(db.query.mock.calls[2][0]).toContain("run.snapshot_id = j.id AND run.status IN ('succeeded', 'partial')");
    expect(db.query.mock.calls[2][0]).toContain("f.indexing_job_id = j.id AND f.id = $4::uuid");
    expect(db.query.mock.calls[2][1]).toEqual([inputs.repositoryId, inputs.snapshotId, inputs.analysisRunId, inputs.focusFileId]);
    expect(db.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("returns a late checkout without data queries after request cancellation", async () => {
    const db = mockClient();
    const signal = new AbortController();
    let grantCheckout: (value: PoolClient) => void = () => undefined;
    const checkout = new Promise<PoolClient>((resolve) => { grantCheckout = resolve; });
    const pending = withExplanationRead(signal.signal, vi.fn(), () => checkout);
    const rejection = expect(pending).rejects.toThrow();
    signal.abort();
    grantCheckout(db.client);
    await rejection;
    expect(db.query).not.toHaveBeenCalled();
    expect(db.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("destroys an active transaction on abort and never commits it", async () => {
    const db = mockClient();
    const signal = new AbortController();
    let readStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { readStarted = resolve; });
    let rejectRead: (error: Error) => void = () => undefined;
    const data = new Promise<never>((_, reject) => { rejectRead = reject; });
    db.release.mockImplementation((discard) => {
      if (discard) rejectRead(new Error("connection closed"));
      return undefined;
    });
    const pending = withExplanationRead(signal.signal, async () => { readStarted(); return data; }, db.connect);
    const rejection = expect(pending).rejects.toThrow();
    await started;
    signal.abort();
    await rejection;
    expect(db.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(db.query.mock.calls.map(([text]) => text)).not.toContain("COMMIT");
  });

  it("checks monotonic expiry at checkout before starting SQL", async () => {
    const db = mockClient();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const checkout = vi.fn(async () => { now = 1_501; return db.client; });
      await expect(withExplanationRead(new AbortController().signal, vi.fn(), checkout)).rejects.toThrow();
      expect(db.query).not.toHaveBeenCalled();
      expect(db.release).toHaveBeenCalledExactlyOnceWith(false);
    } finally {
      clock.mockRestore();
    }
  });
});
