import { afterEach, describe, expect, it, vi } from "vitest";

const { startWorker, stopWorker } = vi.hoisted(() => ({ startWorker: vi.fn(), stopWorker: vi.fn() }));

vi.mock("./lib/indexing/worker", () => ({ startIndexingWorker: startWorker, stopIndexingWorker: stopWorker }));

import { register } from "./instrumentation";

afterEach(() => {
  vi.unstubAllEnvs();
  startWorker.mockReset();
  stopWorker.mockReset();
  vi.useRealTimers();
});

function productionEnvironment() {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_PHASE", "phase-production-server");
  vi.stubEnv("VITEST", undefined);
}
describe("Next.js worker instrumentation", () => {
  it.each([
    ["edge runtime", "edge", "production", "phase-production-server", undefined],
    ["test runtime", "nodejs", "test", "phase-test", undefined],
    ["Vitest", "nodejs", "production", "phase-production-server", "true"],
    ["production build", "nodejs", "production", "phase-production-build", undefined],
  ])("does not start the worker during %s", async (_label, runtime, nodeEnv, phase, vitest) => {
    vi.stubEnv("NEXT_RUNTIME", runtime);
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("NEXT_PHASE", phase);
    vi.stubEnv("VITEST", vitest);

    await register();

    expect(startWorker).not.toHaveBeenCalled();
  });

  it("starts the process-wide worker only for the Node.js server runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("VITEST", undefined);
    startWorker.mockResolvedValue({ kind: "started", stop: vi.fn() });

    await register();

    expect(startWorker).toHaveBeenCalledOnce();
  });

  it("retries lock contention without blocking registration and stops after acquiring the lock", async () => {
    productionEnvironment();
    vi.useFakeTimers();
    startWorker.mockResolvedValueOnce({ kind: "already_running" })
      .mockResolvedValueOnce({ kind: "already_running" })
      .mockResolvedValue({ kind: "started", stop: vi.fn() });
    await register();
    expect(startWorker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(startWorker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(startWorker).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(startWorker).toHaveBeenCalledTimes(3);
  });

  it("stops retrying at the existing startup budget or on a database failure", async () => {
    productionEnvironment();
    vi.useFakeTimers();
    startWorker.mockResolvedValue({ kind: "already_running" });
    await register();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(startWorker).toHaveBeenCalledTimes(21);
    startWorker.mockReset().mockResolvedValueOnce({ kind: "already_running" })
      .mockResolvedValue({ kind: "database_failure" });
    await register();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(startWorker).toHaveBeenCalledTimes(2);
  });

  it("leaves an initial database failure fail-closed without retrying it", async () => {
    productionEnvironment();
    vi.useFakeTimers();
    startWorker.mockResolvedValue({ kind: "database_failure" });
    await register();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(startWorker).toHaveBeenCalledOnce();
  });

  it("does not schedule another retry when shutdown interrupts an in-flight contention attempt", async () => {
    productionEnvironment();
    vi.useFakeTimers();
    let finishAttempt!: (result: { kind: "already_running" }) => void;
    const pendingAttempt = new Promise<{ kind: "already_running" }>(resolve => { finishAttempt = resolve; });
    startWorker.mockResolvedValueOnce({ kind: "already_running" }).mockReturnValueOnce(pendingAttempt);
    stopWorker.mockResolvedValue(undefined);
    const listeners = process.listeners("SIGTERM");
    await register();
    const cancel = process.listeners("SIGTERM").find(listener => !listeners.includes(listener));
    expect(cancel).toBeDefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(startWorker).toHaveBeenCalledTimes(2);
    cancel?.("SIGTERM");
    finishAttempt({ kind: "already_running" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(startWorker).toHaveBeenCalledTimes(2);
    expect(stopWorker).toHaveBeenCalledOnce();
    expect(process.listeners("SIGTERM")).toEqual(listeners);
  });

  it("cancels pending contention retries when shutdown begins", async () => {
    productionEnvironment();
    vi.useFakeTimers();
    startWorker.mockResolvedValue({ kind: "already_running" });
    stopWorker.mockResolvedValue(undefined);
    const listeners = process.listeners("SIGTERM");
    await register();
    const cancel = process.listeners("SIGTERM").find(listener => !listeners.includes(listener));
    expect(cancel).toBeDefined();
    // Invoke only this registration's handler, never signal the test runner.
    cancel?.("SIGTERM");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(startWorker).toHaveBeenCalledOnce();
    expect(stopWorker).toHaveBeenCalledOnce();
    expect(process.listeners("SIGTERM")).toEqual(listeners);
  });
});
