import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createGateway, readConfiguration, requireVerifiedDatabaseTls } from "./render-gateway.mjs";

const port = Number(process.env.PORT ?? 10000);
const privatePort = 3000;
for (const name of [".next/BUILD_ID", "src/lib/analysis/typescript-parser-worker.cjs",
  "src/lib/analysis/typescript-parser-core.cjs", "node_modules/typescript/lib/typescript.js"]) {
  if (!existsSync(name)) throw new Error("Required runtime asset missing: " + name);
}
if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === privatePort) {
  throw new Error("Invalid public port.");
}
const config = readConfiguration(process.env);
requireVerifiedDatabaseTls(process.env);
const childEnv = { ...process.env, NODE_ENV: "production", PORT: String(privatePort),
  NODE_OPTIONS: "--max-old-space-size=192" };
delete childEnv.REPOCOMPASS_GATEWAY_PASSWORD;
delete childEnv.REPOCOMPASS_ALLOW_LOCAL_MUTATIONS;
const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(privatePort)],
  { env: childEnv, stdio: "inherit" });
const gateway = createGateway(config, privatePort);
let stopping = false;
let unhealthySince = Date.now();
let everReady = false;
let readinessFailure = "worker_probe_unreachable";
// Render starts the new instance before stopping the old one. The first
// process may temporarily lose the advisory-lock race. Restart only after
// prolonged unhealthy readiness, with a longer window for active jobs.
const monitor = setInterval(async () => {
  if (stopping) return;
  let ready = false;
  try {
    const response = await fetch(`http://127.0.0.1:${privatePort}/api/health/worker`, { signal: AbortSignal.timeout(3000) });
    ready = response.ok;
    if (!ready) readinessFailure = response.status === 503 ? "worker_not_ready" : "unexpected_http_status";
    await response.body?.cancel();
  } catch { readinessFailure = "worker_probe_unreachable"; }
  if (ready) { everReady = true; unhealthySince = Date.now(); }
  else if (Date.now() - unhealthySince > (everReady ? 360000 : 120000)) {
    console.error(`Worker readiness unavailable; restarting service. phase=${everReady ? "runtime" : "startup"} reason=${readinessFailure}`);
    stop(true);
  }
}, 5000);
monitor.unref();
function stop(restart = false) {
  if (stopping) return;
  stopping = true;
  clearInterval(monitor);
  if (restart) process.exitCode = 1;
  gateway.close();
  child.kill("SIGTERM");
  setTimeout(() => child.kill("SIGKILL"), 25000).unref();
}
child.on("error", () => { gateway.close(); process.exitCode = 1; });
child.on("exit", (code) => { clearInterval(monitor); gateway.close(); process.exitCode = stopping ? (process.exitCode ?? 0) : code || 1; });
gateway.on("error", () => stop(true));
process.once("SIGTERM", () => stop());
process.once("SIGINT", () => stop());
gateway.listen(port, "0.0.0.0");
