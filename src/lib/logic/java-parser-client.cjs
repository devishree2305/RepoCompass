"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Traced Node worker client. */

const { join } = require("node:path");
const { Worker } = require("node:worker_threads");
const { JAVA_LIMITS } = require("./java-parser-limits.cjs");

let active = false;
const failure = reason => ({ reason, declarations: [], diagnostics: [], astNodesVisited: 0 });

/** One active Java parser in this process. Each request owns a fresh worker and WASM instance. */
async function parseJavaRaw(source, { signal, timeoutMs = JAVA_LIMITS.timeoutMs, mode = "syntax", maxAstNodes = JAVA_LIMITS.astNodes } = {}) {
  if (mode !== "syntax" && mode !== "cfg" && mode !== "spring") return failure("parser_failure");
  if (!Number.isSafeInteger(maxAstNodes) || maxAstNodes < 1 || maxAstNodes > JAVA_LIMITS.astNodes) return failure("resource_limit");
  if (typeof source !== "string" || source.length > JAVA_LIMITS.sourceBytes ||
      Buffer.byteLength(source, "utf8") > JAVA_LIMITS.sourceBytes) return failure("resource_limit");
  if (!source.isWellFormed() || source.includes("\0")) return failure("syntax_error");
  if (signal?.aborted) return failure("parser_cancelled");
  if (active) return failure("parser_busy");
  active = true;
  const timeout = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(JAVA_LIMITS.timeoutMs, timeoutMs)) : JAVA_LIMITS.timeoutMs;
  const deadline = performance.now() + timeout;
  const cancel = new Int32Array(new SharedArrayBuffer(4));
  let worker;
  let timer;
  let abort;
  let outcome;
  try {
    outcome = await new Promise(resolveResult => {
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolveResult(result);
      };
      abort = () => {
        Atomics.store(cancel, 0, 1);
        finish(failure("parser_cancelled"));
      };
      try {
        // The physical traced CJS entry resolves its WASM assets beside the app.
        // Construct the native worker at runtime so Turbopack does not replace the
        // entry with a bundled thread whose __dirname has a different asset root.
        const entry = join(process.cwd(), "src", "lib", "logic", "java-parser-worker.cjs");
        worker = Reflect.construct(Worker, [entry, {
          workerData: { source, cancel: cancel.buffer, deadline, mode, maxAstNodes }, env: {}, execArgv: [],
          resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
          stdout: true, stderr: true,
        }]);
        worker.stdout.resume();
        worker.stderr.resume();
        worker.once("message", result => finish(performance.now() >= deadline ? failure("parser_timeout") : result));
        worker.on("error", () => finish(failure("parser_unavailable")));
        worker.once("exit", () => finish(failure("parser_unavailable")));
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        timer = setTimeout(() => finish(failure("parser_timeout")), Math.max(0, deadline - performance.now()));
      } catch {
        finish(failure("parser_unavailable"));
      }
    });
  } catch {
    outcome = failure("parser_unavailable");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    Atomics.store(cancel, 0, 1);
    // Hold the concurrency slot until the previous worker has actually terminated.
    // A failed termination leaves the slot closed until process restart.
    try {
      if (worker) await worker.terminate();
      active = false;
    } catch {
      outcome = failure("parser_unavailable");
    }
  }
  return outcome;
}

module.exports = { parseJavaRaw };
