import { afterEach, describe, expect, it, vi } from "vitest";
import { startAnalysisMonitor } from "./analysis-monitor";
import type { AnalysisStatus } from "./analysis-explorer";

const active = { state: "running" } as AnalysisStatus;
const terminal = { state: "partial" } as AnalysisStatus;
const ok = (value: AnalysisStatus) => ({ ok: true as const, value });

afterEach(() => vi.useRealTimers());

describe("startAnalysisMonitor", () => {
  it("polls sequentially and stops at a terminal state", async () => {
    vi.useFakeTimers();
    const poll = vi.fn().mockResolvedValueOnce(ok(active)).mockResolvedValueOnce(ok(terminal));
    const onResult = vi.fn();
    startAnalysisMonitor({ poll, onResult, onTimeout: vi.fn(), intervalMs: 100 });
    await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(onResult).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it("aborts the in-flight request on stop", async () => {
    let signal: AbortSignal | undefined;
    const poll = vi.fn((s: AbortSignal) => { signal = s; return new Promise<ReturnType<typeof ok>>(() => {}); });
    const stop = startAnalysisMonitor({ poll, onResult: vi.fn(), onTimeout: vi.fn() });
    stop();
    expect(signal?.aborted).toBe(true);
  });

  it("uses bounded backoff and reports monitoring timeout without changing analysis state", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn(); const onResult = vi.fn();
    const poll = vi.fn().mockResolvedValue({ ok: false as const, code: "network_error", message: "temporary" });
    startAnalysisMonitor({ poll, onResult, onTimeout, intervalMs: 100, maxRetryMs: 300, maxDurationMs: 250 });
    await Promise.resolve(); await Promise.resolve();
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await Promise.resolve(); await Promise.resolve();
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledTimes(2);
  });
});
