import { startIndexingWorker, stopIndexingWorker } from "./worker";

/** Node-only worker registration and bounded startup lock contention retry. */
export async function registerIndexingWorker(): Promise<void> {
  const result = await startIndexingWorker();
  if (result.kind === "started") {
    console.info("RepoCompass indexing worker started.");
    return;
  }
  if (result.kind !== "already_running") {
    console.error(`RepoCompass indexing worker did not start: ${result.kind}. Check preceding startup stage diagnostics.`);
    return;
  }

  // Let Next become live while a previous deployment still owns the lock.
  // Retry serially without extending the launcher's startup readiness deadline.
  console.warn("RepoCompass indexing worker waiting for the advisory lock held by another session.");
  let remaining = 20;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  function detach() {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  function cancel() {
    stopping = true;
    clearTimeout(timer);
    detach();
    void stopIndexingWorker();
  }
  function schedule() {
    timer = setTimeout(() => void retry(), 5_000);
    timer.unref();
  }
  async function retry() {
    if (stopping) return;
    remaining -= 1;
    const attempt = await startIndexingWorker();
    if (stopping) return;
    if (attempt.kind === "already_running" && remaining > 0) {
      schedule();
      return;
    }
    detach();
    if (attempt.kind === "started") console.info("RepoCompass indexing worker started after advisory lock contention.");
    else console.error(`RepoCompass indexing worker did not start after advisory lock contention: ${attempt.kind}. Check readiness and preceding diagnostics.`);
  }
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  schedule();
}
