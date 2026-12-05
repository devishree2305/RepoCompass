import { afterEach, describe, expect, it, vi } from "vitest";

const { startWorker } = vi.hoisted(() => ({ startWorker: vi.fn() }));

vi.mock("./lib/indexing/worker", () => ({ startIndexingWorker: startWorker }));

import { register } from "./instrumentation";

afterEach(() => {
  vi.unstubAllEnvs();
  startWorker.mockClear();
});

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
});
