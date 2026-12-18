/** Start the in-process runner only in the persistent Node.js server runtime. */
export async function register(): Promise<void> {
  if (
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NODE_ENV === "test" ||
    process.env.VITEST !== undefined ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) {
    return;
  }

  const { startIndexingWorker } = await import("./lib/indexing/worker");
  const result = await startIndexingWorker();
  if (result.kind !== "started") {
    console.error("RepoCompass indexing worker did not start. Check deployment readiness.");
  }
}
