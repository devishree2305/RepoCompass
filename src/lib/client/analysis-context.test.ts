import { afterEach, describe, expect, it, vi } from "vitest";
import { createAnalysisContext } from "./analysis-context";
import type { AnalysisRun, AnalysisStatus } from "./analysis-explorer";

const standard = { id: "00000000-0000-4000-8000-000000000001", status: "succeeded" } as AnalysisRun;
const alternate = { id: "00000000-0000-4000-8000-000000000002", status: "partial" } as AnalysisRun;
const unpublished = { id: "00000000-0000-4000-8000-000000000003", status: "running" } as AnalysisRun;

function ok(state: AnalysisStatus["state"], runs = [standard, alternate, unpublished], snapshotId = "snapshot") {
  return {
    ok: true as const,
    value: {
      repositoryId: "repository", snapshot: { id: snapshotId, commitSha: null, finishedAt: "2026-12-14" },
      recommendedPublishedRunId: standard.id, state, currentRun: unpublished, runs, runCount: runs.length, runsTruncated: false,
    } satisfies AnalysisStatus,
  };
}

afterEach(() => vi.useRealTimers());

describe("shared analysis context", () => {
  it("keeps one sequential monitor and a shared published override across status refreshes", async () => {
    vi.useFakeTimers();
    const fetchStatus = vi.fn().mockResolvedValueOnce(ok("running")).mockResolvedValueOnce(ok("succeeded"));
    const onChange = vi.fn();
    const context = createAnalysisContext("repository", "snapshot", onChange, fetchStatus);
    context.retryStatus();
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ run: standard }));
    context.selectRun(alternate.id);
    context.selectRun(unpublished.id);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ run: alternate }));
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ run: alternate }));
    await vi.advanceTimersByTimeAsync(4500);
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    context.dispose();
  });

  it("retains the selected run through a status failure and falls back if it is no longer published", async () => {
    vi.useFakeTimers();
    const fetchStatus = vi.fn().mockResolvedValueOnce(ok("running"))
      .mockResolvedValueOnce({ ok: false, code: "network_error", message: "temporary" })
      .mockResolvedValueOnce(ok("succeeded", [standard]));
    const onChange = vi.fn();
    const context = createAnalysisContext("repository", "snapshot", onChange, fetchStatus);
    context.retryStatus();
    await vi.advanceTimersByTimeAsync(0);
    context.selectRun(alternate.id);
    await vi.advanceTimersByTimeAsync(1500);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ run: alternate, statusError: "temporary" }));
    context.retryStatus();
    await vi.advanceTimersByTimeAsync(3500);
    expect(fetchStatus).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ run: standard, statusError: "" }));
    context.dispose();
  });

  it("cancels superseded monitors and ignores late results after scope disposal", async () => {
    let resolveOld: (result: ReturnType<typeof ok>) => void = () => { throw new Error("No active poll"); };
    const waiting = new Promise<ReturnType<typeof ok>>((resolve) => { resolveOld = resolve; });
    const fetchStatus = vi.fn().mockReturnValueOnce(waiting).mockReturnValueOnce(waiting)
      .mockResolvedValueOnce(ok("succeeded", [standard, alternate], "next"));
    const previous = vi.fn();
    const current = vi.fn();
    const old = createAnalysisContext("repository", "snapshot", previous, fetchStatus);
    old.retryStatus();
    old.retryStatus();
    expect(fetchStatus.mock.calls[0][2].aborted).toBe(true);
    old.dispose();
    expect(fetchStatus.mock.calls[1][2].aborted).toBe(true);

    const next = createAnalysisContext("repository", "next", current, fetchStatus);
    next.retryStatus();
    expect(fetchStatus).toHaveBeenLastCalledWith("repository", "next", expect.any(AbortSignal));
    resolveOld(ok("succeeded"));
    await waiting;
    expect(previous).not.toHaveBeenCalled();
    expect(current).toHaveBeenLastCalledWith(expect.objectContaining({ run: standard }));
    next.dispose();
  });
});
