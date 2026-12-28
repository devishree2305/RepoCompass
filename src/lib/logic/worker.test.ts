import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AcquiredWorkerLockSession } from "../indexing/lifecycle";
import { LOGIC_LIMITS } from "./contracts";
import { extractJavaLogic } from "./java-extractor";
import { extractSpringEvidence, normalizeSpringEvidence } from "./java-spring";
import { extractTypeScriptLogic } from "./typescript-extractor";
import { type LogicRun } from "./persistence";
import { logicVersions, validateFileInput, type FileSource, type LogicFileInput, type LogicProfile } from "./persistence-validation";
import { configuredLogicProfile, processClaimedLogicRun, type LogicWorkerDependencies } from "./worker";

function fixture(sources: { path: string; text: string | null; language?: FileSource["language"] }[], profile: LogicProfile = "typescript") {
  const run: LogicRun = { id: randomUUID(), repositoryId: randomUUID(), snapshotId: randomUUID(), ...logicVersions(profile), status: "running",
    attemptCount: 1, eligibleFilesTotal: sources.length, filesTotal: sources.length, filesProcessed: 0, functionsTotal: 0,
    sourceBytes: 0, astNodesVisited: 0, resultBytes: 0, elapsedMs: 0, coverageReasons: [], failureCode: null };
  let progress = { ...run };
  const files: FileSource[] = sources.map(({ path, text, language }, ordinal) => ({ fileId: randomUUID(), ordinal, relativePath: path,
    language: language ?? (path.endsWith(".java") ? "java" : path.endsWith(".js") ? "javascript" : "typescript"),
    contentSha256: text === null ? null : createHash("sha256").update(text).digest("hex"), storedBytes: text === null ? null : Buffer.byteLength(text), source: text }));
  const outcomes: LogicFileInput[] = [];
  const assertHeld = vi.fn(async () => true);
  const session = { client: { query: vi.fn() }, assertHeld } as unknown as AcquiredWorkerLockSession;
  const dependencies = {
    manifest: vi.fn<LogicWorkerDependencies["manifest"]>(async () => ({ kind: "ok", value: files.map(({ fileId, ordinal, relativePath, language, contentSha256, storedBytes }) =>
      ({ fileId, ordinal, relativePath, language, contentSha256, storedBytes })) })),
    source: vi.fn<LogicWorkerDependencies["source"]>(async (_attempt, id) => ({ kind: "ok", value: files.find(file => file.fileId === id)! })),
    persist: vi.fn<LogicWorkerDependencies["persist"]>(async (_attempt, inputs, held) => {
      if (!(await held.assertHeld())) return { kind: "worker_lock_lost" };
      for (const input of inputs) {
        expect(input.ordinal).toBe(progress.filesProcessed);
        const checked = validateFileInput(input, files[input.ordinal], run);
        progress = { ...progress, filesProcessed: progress.filesProcessed + 1, functionsTotal: progress.functionsTotal + checked.usage.functions,
          sourceBytes: progress.sourceBytes + checked.usage.sourceBytes, astNodesVisited: progress.astNodesVisited + checked.usage.astNodesVisited,
          elapsedMs: progress.elapsedMs + checked.usage.elapsedMs, resultBytes: progress.resultBytes + checked.resultBytes };
        outcomes.push(input);
      }
      return { kind: "ok", value: progress };
    }),
    complete: vi.fn<LogicWorkerDependencies["complete"]>(async (_attempt, held) => await held.assertHeld() ?
      { kind: "ok", value: { ...progress, status: "succeeded" } } : { kind: "worker_lock_lost" }),
    fail: vi.fn<LogicWorkerDependencies["fail"]>(async () => ({ kind: "ok", value: { ...progress, status: "failed" } })),
    retry: vi.fn<LogicWorkerDependencies["retry"]>(async () => ({ kind: "ok", value: { ...run, status: "queued" } })),
    typescript: vi.fn(extractTypeScriptLogic), java: vi.fn(extractJavaLogic), spring: vi.fn(extractSpringEvidence),
  };
  return { run, files, outcomes, dependencies, session, assertHeld, progress: () => progress };
}

describe("bounded optional logic worker", () => {
  it("enables only explicit known profiles", () => {
    expect([undefined, "", "true", "JAVA", "unknown"].map(configuredLogicProfile)).toEqual(Array(5).fill(undefined));
    expect(["typescript", "java", "spring"].map(configuredLogicProfile)).toEqual(["typescript", "java", "spring"]);
  });

  it("processes real JS, TS and Java CFG plus Spring evidence in manifest order on the same client", async () => {
    const f = fixture([{ path: "a.js", text: "function a(){return 1;}" }, { path: "b.ts", text: "function b():number{return 2;}" },
      { path: "C.java", text: "class C { int c(){return 3;} }" }, { path: "missing.ts", text: null }], "spring");
    expect(await processClaimedLogicRun(f.run, f.session, new AbortController().signal, f.dependencies)).toBe("completed");
    expect(f.outcomes.map(row => row.kind)).toEqual(["extracted", "extracted", "extracted", "skipped"]);
    expect(f.outcomes[3]).toMatchObject({ reason: "source_unavailable" });
    expect(f.progress()).toMatchObject({ functionsTotal: 3, filesProcessed: 4 });
    expect(f.dependencies.spring).toHaveBeenCalledOnce();
    expect(f.dependencies.persist.mock.calls.every(call => call[2].client === f.session.client)).toBe(true);
    expect(f.dependencies.complete).toHaveBeenCalledOnce();
  });

  it("shares the remaining run visit allowance and records skipped files after exhaustion", async () => {
    const f = fixture(Array.from({ length: 12 }, (_, i) => ({ path: `f${i}.ts`, text: "const x=1;" })));
    const budgets: number[] = [];
    f.dependencies.typescript.mockImplementation((_file, source, options) => {
      const limit = options?.maxAstNodes;
      if (limit === undefined) throw new Error("Missing visit budget.");
      budgets.push(limit);
      return { coverage: "complete", reasons: [], functions: [], usage: { sourceBytes: Buffer.byteLength(source), functions: 0,
        astNodesVisited: budgets.length === 10 ? limit - 1 : limit, elapsedMs: 1 } };
    });
    expect(await processClaimedLogicRun(f.run, f.session, new AbortController().signal, f.dependencies)).toBe("completed");
    expect(budgets).toEqual([...Array(10).fill(LOGIC_LIMITS.astNodesPerFile), 1]);
    expect(f.dependencies.source).toHaveBeenCalledTimes(11);
    expect(f.outcomes[11]).toMatchObject({ kind: "skipped", reason: "resource_limit" });
    expect(f.progress().astNodesVisited).toBe(LOGIC_LIMITS.astNodesPerRun);
  });

  it("reserves unknown visits after Java parser termination without fabricating persisted measurements", async () => {
    const f = fixture(Array.from({ length: 11 }, (_, i) => ({ path: `C${i}.java`, text: "class C {}" })), "java");
    f.dependencies.java.mockImplementation(async (_file, source) => ({ coverage: "unsupported", reasons: ["parser_timeout"], functions: [], diagnostics: [],
      usage: { sourceBytes: Buffer.byteLength(source), astNodesVisited: 0, functions: 0, elapsedMs: 1 } }));
    expect(await processClaimedLogicRun(f.run, f.session, new AbortController().signal, f.dependencies)).toBe("completed");
    expect(f.dependencies.java).toHaveBeenCalledTimes(10);
    expect(f.progress().astNodesVisited).toBe(0);
    expect(f.outcomes[10]).toMatchObject({ kind: "skipped", reason: "resource_limit" });
  });

  it("charges fetched source even when its result is discarded and batches explicit resource skips", async () => {
    const text = "/*" + "a".repeat(LOGIC_LIMITS.sourceBytesPerFile - 4) + "*/";
    const f = fixture([...Array.from({ length: 22 }, (_, i) => ({ path: `f${i}.ts`, text })), { path: "absent.ts", text: null }]);
    f.dependencies.typescript.mockImplementation((_file, source) => ({ coverage: "complete", reasons: [], functions: [],
      usage: { sourceBytes: Buffer.byteLength(source), astNodesVisited: 1, functions: 0, elapsedMs: 1 } }));
    f.dependencies.persist.mockResolvedValueOnce({ kind: "resource_limit" });
    expect(await processClaimedLogicRun(f.run, f.session, new AbortController().signal, f.dependencies)).toBe("completed");
    expect(f.dependencies.source).toHaveBeenCalledTimes(20);
    expect(f.outcomes[0]).toMatchObject({ kind: "skipped", reason: "resource_limit" });
    expect(f.outcomes.slice(20).map(row => row.kind === "skipped" ? row.reason : "extracted")).toEqual(["resource_limit", "resource_limit", "source_unavailable"]);
    expect(f.progress().sourceBytes).toBe(19 * LOGIC_LIMITS.sourceBytesPerFile);
    expect(f.dependencies.persist.mock.calls.some(call => call[1].length === 3)).toBe(true);
  });

  it("gives Spring only the remaining file budget and defers it when canonical admission fails", async () => {
    const f = fixture([{ path: "A.java", text: "class A {}" }], "spring");
    f.dependencies.java.mockImplementation(async (_file, source) => ({ coverage: "complete", reasons: [], functions: [], diagnostics: [],
      usage: { sourceBytes: Buffer.byteLength(source), astNodesVisited: LOGIC_LIMITS.astNodesPerFile - 10, functions: 0, elapsedMs: 100 } }));
    f.dependencies.spring.mockImplementation(async (file, source, options) => {
      expect(options?.maxAstNodes).toBe(10);
      expect(options?.timeoutMs).toBeLessThanOrEqual(LOGIC_LIMITS.elapsedMsPerFile - 100);
      return normalizeSpringEvidence({ reason: "resource_limit", declarations: [], diagnostics: [], astNodesVisited: 10 }, file, source, 1);
    });
    f.dependencies.persist.mockResolvedValueOnce({ kind: "resource_limit" });
    expect(await processClaimedLogicRun(f.run, f.session, new AbortController().signal, f.dependencies)).toBe("completed");
    expect(f.dependencies.java).toHaveBeenCalledOnce();
    expect(f.dependencies.spring).toHaveBeenCalledOnce();
    expect(f.outcomes[0]).toMatchObject({ kind: "extracted", spring: { kind: "skipped", reason: "resource_limit" } });
    expect(f.progress().astNodesVisited).toBe(LOGIC_LIMITS.astNodesPerFile - 10);
  });

  it("defers optional Spring to reserve visit capacity for later CFG candidates", async () => {
    const f = fixture([{ path: "A.java", text: "class A { int f(){return 1;} }" },
      ...Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.ts`, text: "function f(){return 1;}" }))], "spring");
    expect(await processClaimedLogicRun(f.run, f.session, new AbortController().signal, f.dependencies)).toBe("completed");
    expect(f.dependencies.spring).not.toHaveBeenCalled();
    expect(f.outcomes[0]).toMatchObject({ kind: "extracted", spring: { kind: "skipped", reason: "resource_limit" } });
    expect(f.dependencies.typescript).toHaveBeenCalledTimes(10);
    expect(f.progress().functionsTotal).toBe(11);
  });

  it("propagates real bounded AST allowances to TypeScript and isolated Java parsers", async () => {
    const f = fixture([{ path: "a.ts", text: "function f(){return 1;}" }, { path: "B.java", text: "class B { void f(){x();} }" }], "java");
    const { fileIdentity } = await import("./persistence-validation");
    expect(extractTypeScriptLogic(fileIdentity(f.run, f.files[0]), f.files[0].source!, { maxAstNodes: 1 })).toMatchObject({ reasons: ["resource_limit"], usage: { astNodesVisited: 1 } });
    expect(await extractJavaLogic(fileIdentity(f.run, f.files[1]), f.files[1].source!, { maxAstNodes: 1 })).toMatchObject({ reasons: ["resource_limit"], usage: { astNodesVisited: 1 } });
  });

  it("rejects stale ownership before manifest access and rejects lock loss during persistence", async () => {
    const stale = fixture([{ path: "a.ts", text: "function a(){}" }]);
    stale.assertHeld.mockResolvedValue(false);
    expect(await processClaimedLogicRun(stale.run, stale.session, new AbortController().signal, stale.dependencies)).toBe("worker_lock_lost");
    expect(stale.dependencies.manifest).not.toHaveBeenCalled();
    const active = fixture([{ path: "a.ts", text: "function a(){}" }]);
    active.dependencies.typescript.mockImplementation((file, source, options) => {
      active.assertHeld.mockResolvedValue(false);
      return extractTypeScriptLogic(file, source, options);
    });
    expect(await processClaimedLogicRun(active.run, active.session, new AbortController().signal, active.dependencies)).toBe("worker_lock_lost");
    expect(active.outcomes).toEqual([]);
    expect(active.dependencies.complete).not.toHaveBeenCalled();
    expect(active.dependencies.fail).not.toHaveBeenCalled();
  });

  it("interrupts parser work on cancellation and leaves recovery to the next lock owner", async () => {
    const f = fixture([{ path: "A.java", text: "class A {}" }], "java");
    const controller = new AbortController();
    f.dependencies.java.mockImplementation(async (file, source, options) => {
      controller.abort();
      expect(options?.signal?.aborted).toBe(true);
      return extractJavaLogic(file, source, options);
    });
    expect(await processClaimedLogicRun(f.run, f.session, controller.signal, f.dependencies)).toBe("interrupted");
    expect(f.dependencies.persist).not.toHaveBeenCalled();
    expect(f.dependencies.complete).not.toHaveBeenCalled();
    expect(f.dependencies.fail).not.toHaveBeenCalled();
  });

  it("fences cancellation during publication and never marks completion on the released guard", async () => {
    const f = fixture([{ path: "a.ts", text: "function a(){}" }]);
    const controller = new AbortController();
    f.dependencies.complete.mockImplementation(async (_attempt, held) => {
      expect(await held.assertHeld()).toBe(true);
      controller.abort();
      expect(await held.assertHeld()).toBe(false);
      return { kind: "worker_lock_lost" };
    });
    expect(await processClaimedLogicRun(f.run, f.session, controller.signal, f.dependencies)).toBe("interrupted");
    expect(f.dependencies.fail).not.toHaveBeenCalled();
  });

  it("fails expired attempts under the held session and retries only within the attempt limit", async () => {
    for (const count of [1, 3]) {
      const f = fixture([{ path: "A.java", text: "class A {}" }], "java");
      f.run.attemptCount = count;
      f.dependencies.java.mockImplementation(async (file, source, options) => {
        await new Promise<void>(resolve => {
          if (options?.signal?.aborted) resolve();
          else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return extractJavaLogic(file, source, options);
      });
      expect(await processClaimedLogicRun(f.run, f.session, new AbortController().signal, f.dependencies, 250)).toBe(count === 1 ? "retry_queued" : "failed");
      expect(f.dependencies.fail).toHaveBeenCalledWith(expect.objectContaining({ attemptCount: count }), "logic_timeout", f.session);
      expect(f.dependencies.retry).toHaveBeenCalledTimes(count === 1 ? 1 : 0);
      expect(f.dependencies.complete).not.toHaveBeenCalled();
    }
  });
});
