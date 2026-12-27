import type { AcquiredWorkerLockSession } from "../indexing/lifecycle";
import { LOGIC_LIMITS, type LogicFileUsage } from "./contracts";
import { extractJavaLogic } from "./java-extractor";
import { extractSpringEvidence } from "./java-spring";
import { extractTypeScriptLogic } from "./typescript-extractor";
import {
  completeLogicRun, failLogicRun, getLogicManifest, getLogicSource, logicAttempt,
  persistLogicBatch, retryFailedLogicRun, type LogicFailureCode, type LogicPersistenceResult, type LogicRun,
} from "./persistence";
import {
  fileIdentity, integer, isLogicSourcePath, jsonBytes, LOGIC_PERSISTENCE_LIMITS, supportedVersions,
  type LogicFileInput, type LogicProfile, type ManifestFile,
} from "./persistence-validation";

/** Only explicit, known profiles enable database access for the optional queue. */
export function configuredLogicProfile(value: string | undefined): LogicProfile | undefined {
  return value === "typescript" || value === "java" || value === "spring" ? value : undefined;
}

export interface LogicWorkerDependencies {
  manifest: typeof getLogicManifest;
  source: typeof getLogicSource;
  persist: typeof persistLogicBatch;
  complete: typeof completeLogicRun;
  fail: typeof failLogicRun;
  retry: typeof retryFailedLogicRun;
  typescript: typeof extractTypeScriptLogic;
  java: typeof extractJavaLogic;
  spring: typeof extractSpringEvidence;
}

const defaults: LogicWorkerDependencies = {
  manifest: getLogicManifest, source: getLogicSource, persist: persistLogicBatch, complete: completeLogicRun,
  fail: failLogicRun, retry: retryFailedLogicRun, typescript: extractTypeScriptLogic,
  java: extractJavaLogic, spring: extractSpringEvidence,
};

export type ProcessLogicResult = "completed" | "retry_queued" | "failed" | "interrupted" | "worker_lock_lost";
type SkipReason = Extract<LogicFileInput, { kind: "skipped" }>["reason"];
type ParserObservation = { usage: LogicFileUsage; reasons: readonly string[] };

class LogicWorkError extends Error {
  constructor(readonly reason: LogicFailureCode | "worker_lock_lost") { super(reason); }
}

function skipped(file: ManifestFile, reason: SkipReason): LogicFileInput {
  return { kind: "skipped", fileId: file.fileId, ordinal: file.ordinal, contentSha256: file.contentSha256, reason };
}

/** Process one already-claimed attempt sequentially on its lock-owning session. */
export async function processClaimedLogicRun(run: LogicRun, session: AcquiredWorkerLockSession, signal: AbortSignal,
  dependencies: LogicWorkerDependencies = defaults, deadlineMs: number = LOGIC_LIMITS.elapsedMsPerRun): Promise<ProcessLogicResult> {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > LOGIC_LIMITS.elapsedMsPerRun) throw new RangeError("Invalid logic deadline.");
  if (run.status !== "running" || !supportedVersions(run) || run.filesProcessed !== 0) return "failed";
  const attempt = logicAttempt(run);
  const controller = new AbortController();
  const deadlineAt = performance.now() + deadlineMs;
  // Leave a small bounded window for recording remaining skip outcomes and publication.
  const parseUntil = deadlineAt - Math.min(LOGIC_LIMITS.elapsedMsPerFile, Math.floor(deadlineMs / 10));
  const abortFromParent = () => controller.abort();
  signal.addEventListener("abort", abortFromParent, { once: true });
  if (signal.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  const active = () => !controller.signal.aborted && performance.now() < deadlineAt;
  // Re-check cancellation/deadline at persistence's transaction ownership fences.
  // Failure/retry uses the original session so an expired attempt can be terminally failed.
  const guarded: AcquiredWorkerLockSession = {
    client: session.client,
    assertHeld: async () => active() && await session.assertHeld() && active(),
  };
  let progress = run;
  let spentSource = run.sourceBytes, spentVisits = run.astNodesVisited, spentElapsed = run.elapsedMs;
  let pendingSkips: LogicFileInput[] = [];

  try {
    assertActive();
    if (!(await session.assertHeld().catch(() => false))) return "worker_lock_lost";
    const manifest = required(await dependencies.manifest(attempt, guarded), "logic_timeout");
    if (manifest.length !== run.filesTotal || manifest.length > LOGIC_LIMITS.filesPerRun ||
        manifest.some((file, ordinal) => file.ordinal !== ordinal)) throw new LogicWorkError("logic_persistence_failed");

    for (const item of manifest) {
      assertActive();
      const reason = skipReason(item);
      if (reason) { await queueSkip(item, reason); continue; }
      await flushSkips();
      const source = required(await dependencies.source(attempt, item.fileId, guarded), "logic_timeout");
      if (source.fileId !== item.fileId || source.ordinal !== item.ordinal || source.contentSha256 !== item.contentSha256 ||
          source.relativePath !== item.relativePath || source.language !== item.language || source.storedBytes !== item.storedBytes) {
        throw new LogicWorkError("logic_persistence_failed");
      }
      if (source.source === null) { await queueSkip(item, "resource_limit"); continue; }
      if (source.storedBytes === null) throw new LogicWorkError("logic_persistence_failed");
      spentSource += source.storedBytes;
      const file = fileIdentity(run, source);
      const budget = modeBudget(0, 0);
      if (!budget) { await queueSkip(item, "resource_limit"); continue; }
      const cfg = item.language === "java" ? await dependencies.java(file, source.source, { ...budget, signal: controller.signal }) :
        dependencies.typescript(file, source.source, budget);
      assertActive();
      const chargedCfg = charge(cfg, budget, item.language === "java", source.storedBytes);
      if ((cfg.reasons as readonly string[]).some(reason => reason === "parser_unavailable" || reason === "parser_busy")) throw new LogicWorkError("logic_unavailable");
      if (cfg.usage.elapsedMs > budget.timeoutMs || cfg.usage.functions > LOGIC_LIMITS.functionsPerRun - progress.functionsTotal) {
        await queueSkip(item, "resource_limit"); continue;
      }

      const wantsSpring = item.language === "java" && run.springExtractorVersion !== null;
      let spring: unknown = null;
      const deferred = { kind: "skipped", reason: "resource_limit" } as const;
      if (wantsSpring) {
        spring = deferred;
        // Preserve capacity for the remaining eligible CFG candidates. Spring is
        // optional and receives only the excess visit/time and response allowance.
        const remainingCfg = manifest.slice(item.ordinal + 1).filter(file => file.storedBytes !== null &&
          file.storedBytes <= LOGIC_LIMITS.sourceBytesPerFile && isLogicSourcePath(file)).length;
        const springBudget = modeBudget(chargedCfg, cfg.usage.elapsedMs, remainingCfg);
        const responseRoom = LOGIC_LIMITS.resultBytesPerRun - progress.resultBytes - jsonBytes(cfg);
        if (springBudget && responseRoom >= (remainingCfg + 1) * LOGIC_LIMITS.responseBytesPerFunction &&
            !cfg.reasons.includes("resource_limit") && !cfg.reasons.includes("parser_timeout")) {
          const evidence = await dependencies.spring(fileIdentity(run, source, true), source.source, { ...springBudget, signal: controller.signal });
          assertActive();
          charge(evidence, springBudget, true, source.storedBytes);
          if (evidence.usage.elapsedMs <= springBudget.timeoutMs) spring = evidence;
        }
      }
      const input: LogicFileInput = { kind: "extracted", fileId: item.fileId, ordinal: item.ordinal,
        contentSha256: item.contentSha256, cfg, spring };
      // Committing one extracted file at a time provides an atomic canonical-size
      // fallback without discarding other valid CFGs or re-running any parser.
      let result = await persist([input]);
      if (result.kind === "resource_limit" && wantsSpring && spring !== deferred) result = await persist([{ ...input, spring: deferred }]);
      if (result.kind === "resource_limit") { await queueSkip(item, "resource_limit"); continue; }
      progress = required(result);
    }
    await flushSkips();
    assertActive();
    const result = await dependencies.complete(attempt, guarded);
    if (result.kind === "ok") return "completed";
    required(result, "logic_timeout");
    return "failed";
  } catch (error) {
    if (!(await session.assertHeld().catch(() => false))) return "worker_lock_lost";
    if (signal.aborted) return "interrupted";
    if (error instanceof LogicWorkError && error.reason === "worker_lock_lost" && active()) return "worker_lock_lost";
    const code = !active() ? "logic_timeout" : error instanceof LogicWorkError ?
      (error.reason === "worker_lock_lost" ? "logic_interrupted" : error.reason) : "logic_unavailable";
    return await failAndRetry(code);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abortFromParent);
  }

  function assertActive() {
    if (signal.aborted) throw new LogicWorkError("logic_interrupted");
    if (!active()) throw new LogicWorkError("logic_timeout");
  }

  function required<T>(result: LogicPersistenceResult<T>, resourceError: LogicFailureCode = "logic_persistence_failed"): T {
    assertActive();
    if (result.kind === "ok") return result.value;
    throw new LogicWorkError(result.kind === "worker_lock_lost" ? "worker_lock_lost" : result.kind === "resource_limit" ? resourceError : "logic_persistence_failed");
  }

  function modeBudget(fileVisits: number, fileElapsed: number, reservedFiles = 0) {
    const reservedVisits = reservedFiles * LOGIC_LIMITS.astNodesPerFile;
    const reservedElapsed = reservedFiles * LOGIC_LIMITS.elapsedMsPerFile;
    const maxAstNodes = Math.min(LOGIC_LIMITS.astNodesPerFile - fileVisits, LOGIC_LIMITS.astNodesPerRun - spentVisits - reservedVisits);
    const timeoutMs = Math.min(LOGIC_LIMITS.elapsedMsPerFile - fileElapsed, LOGIC_LIMITS.elapsedMsPerRun - spentElapsed - reservedElapsed,
      Math.floor(parseUntil - performance.now()) - reservedElapsed);
    return maxAstNodes > 0 && timeoutMs > 0 ? { maxAstNodes, timeoutMs } : null;
  }

  function skipReason(file: ManifestFile): SkipReason | null {
    if (file.storedBytes === null) return "source_unavailable";
    if (!isLogicSourcePath(file)) return "invalid_source";
    if (file.storedBytes > LOGIC_LIMITS.sourceBytesPerFile || spentSource + file.storedBytes > LOGIC_LIMITS.sourceBytesPerRun ||
        progress.functionsTotal >= LOGIC_LIMITS.functionsPerRun || progress.resultBytes >= LOGIC_LIMITS.resultBytesPerRun || !modeBudget(0, 0)) return "resource_limit";
    return null;
  }

  function charge(observation: ParserObservation, budget: { maxAstNodes: number; timeoutMs: number }, java: boolean, sourceBytes: number): number {
    const { astNodesVisited, elapsedMs } = observation.usage;
    if (!integer(astNodesVisited, budget.maxAstNodes) || !integer(elapsedMs, Number.MAX_SAFE_INTEGER) ||
        observation.usage.sourceBytes !== sourceBytes || !integer(observation.usage.functions, LOGIC_LIMITS.functionsPerFile)) {
      throw new LogicWorkError("logic_unavailable");
    }
    // A terminated isolated parser may have no final visit observation. Charge
    // its reserved allowance to runtime admission, without changing persisted usage.
    const uncertain = java && observation.reasons.some(reason => ["parser_timeout", "parser_failure", "parser_unavailable", "parser_cancelled", "parser_busy"].includes(reason));
    const charged = uncertain ? budget.maxAstNodes : astNodesVisited;
    spentVisits += charged;
    spentElapsed += elapsedMs;
    return charged;
  }

  async function persist(items: LogicFileInput[]) {
    assertActive();
    const result = await dependencies.persist(attempt, items, guarded);
    assertActive();
    return result;
  }

  async function queueSkip(file: ManifestFile, reason: SkipReason) {
    pendingSkips.push(skipped(file, reason));
    if (pendingSkips.length >= LOGIC_PERSISTENCE_LIMITS.batchFiles) await flushSkips();
  }

  async function flushSkips() {
    if (pendingSkips.length === 0) return;
    progress = required(await persist(pendingSkips), "logic_timeout");
    pendingSkips = [];
  }

  async function failAndRetry(code: LogicFailureCode): Promise<ProcessLogicResult> {
    if (signal.aborted) return "interrupted";
    try {
      const failed = await dependencies.fail(attempt, code, session);
      if (failed.kind === "worker_lock_lost") return "worker_lock_lost";
      if (failed.kind !== "ok" || signal.aborted || run.attemptCount >= LOGIC_PERSISTENCE_LIMITS.attempts) return "failed";
      const retry = await dependencies.retry(attempt, session);
      if (retry.kind === "worker_lock_lost") return "worker_lock_lost";
      return retry.kind === "ok" ? "retry_queued" : "failed";
    } catch { return "failed"; }
  }
}
