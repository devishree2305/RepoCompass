"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Node worker entry is intentionally CommonJS for file tracing. */

const { parentPort } = require("node:worker_threads");
const { parseSource } = require("./typescript-parser-core.cjs");

if (!parentPort) throw new Error("worker_required");

parentPort.on("message", (message) => {
  if (!message || !Number.isSafeInteger(message.id) || typeof message.fileName !== "string" || typeof message.sourceText !== "string") return;
  try {
    const result = parseSource(message.fileName, message.sourceText);
    parentPort.postMessage({ id: message.id, ok: true, result });
  } catch {
    parentPort.postMessage({ id: message.id, ok: false });
  }
});
