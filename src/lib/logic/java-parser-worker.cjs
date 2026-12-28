"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Traced Node worker asset. */

const { parentPort, workerData } = require("node:worker_threads");
const { parseJava } = require("./java-parser-core.cjs");

if (!parentPort) throw new Error("worker_required");

const cancel = new Int32Array(workerData.cancel);
const cancellation = () => Atomics.load(cancel, 0) !== 0 ? "parser_cancelled" :
  performance.now() >= workerData.deadline ? "parser_timeout" : null;

parseJava(workerData.source, cancellation, workerData.mode, workerData.maxAstNodes).then(result => parentPort.postMessage(result), () => {
  parentPort.postMessage({ reason: "parser_failure", declarations: [], diagnostics: [], astNodesVisited: 0 });
});
