"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Standalone Node benchmark is an executable CommonJS script. */

const { performance } = require("node:perf_hooks");
const { Worker } = require("node:worker_threads");
const { join } = require("node:path");

const initializationStart = performance.now();
const { parseSource } = require("../src/lib/analysis/typescript-parser-core.cjs");
const parserInitializationMs = performance.now() - initializationStart;
const maxBytes = 256 * 1024;
const padding = (text, comment = "\n// bounded synthetic padding\n") => {
  const bounded = text.slice(0, maxBytes);
  const missingBytes = maxBytes - Buffer.byteLength(bounded);
  return bounded + comment.repeat(Math.ceil(missingBytes / Buffer.byteLength(comment))).slice(0, missingBytes);
};

const ordinary = Array.from({ length: 8_000 }, (_, index) => `const value${index} = ${index};`).join("\n");
const malformed = padding(Array.from({ length: 300 }, (_, index) => `const broken${index} = ;`).join("\n"));
const deep = padding(`const root = ${"({ child: ".repeat(128)}0${" })".repeat(128)};`);
const declarationHeavy = padding(Array.from({ length: 5_000 }, (_, index) => `export interface Shape${index} { value: string; nested?: ReadonlyArray<Shape${Math.max(0, index - 1)}> }`).join("\n"));
const cases = [
  { name: "ordinary", fileName: "ordinary.ts", text: ordinary },
  { name: "malformed-near-limit", fileName: "malformed.ts", text: malformed },
  { name: "deep-nesting-near-limit", fileName: "deep.ts", text: deep },
  { name: "declaration-heavy-near-limit", fileName: "declarations.ts", text: declarationHeavy },
];

function timedParse(item) {
  const start = performance.now();
  const summary = parseSource(item.fileName, item.text);
  return { elapsedMs: performance.now() - start, summary };
}

function workerRequest(worker, id, item) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("benchmark_timeout")), 2_500);
    const onError = (error) => { clearTimeout(timeout); reject(error); };
    const onMessage = (message) => {
      if (message.id !== id) return;
      clearTimeout(timeout);
      worker.off("message", onMessage);
      worker.off("error", onError);
      if (!message.ok) reject(new Error("benchmark_worker_failure"));
      else resolve(message.result);
    };
    worker.once("error", onError);
    worker.on("message", onMessage);
    worker.postMessage({ id, fileName: item.fileName, sourceText: item.text });
  });
}

async function main() {
  for (const item of cases) timedParse(item); // warm the module and JIT before measurements
  const small = { fileName: "small.ts", text: "const ready = true;" };
  const directSmallRuns = Array.from({ length: 10 }, () => timedParse(small).elapsedMs).sort((a, b) => a - b);
  const warmSmallDirectParseMedianMs = directSmallRuns[Math.floor(directSmallRuns.length / 2)];
  const direct = cases.map((item) => {
    const runs = Array.from({ length: 7 }, () => timedParse(item));
    const middle = [...runs.map(({ elapsedMs }) => elapsedMs)].sort((a, b) => a - b)[3];
    const result = runs.at(-1).summary;
    return {
      name: item.name,
      bytes: Buffer.byteLength(item.text),
      warmMedianMs: Number(middle.toFixed(3)),
      astNodesVisited: result.astNodesVisited,
      traversalTruncated: result.traversalTruncated,
      declarations: result.declarations.length,
      declarationsTruncated: result.declarationsTruncated,
      moduleReferences: result.moduleReferences.length,
      diagnostics: result.diagnostics.length,
    };
  });

  const worker = new Worker(join(__dirname, "..", "src", "lib", "analysis", "typescript-parser-worker.cjs"), {
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  const startupStart = performance.now();
  try {
    await workerRequest(worker, 1, { fileName: "small.ts", text: "const ready = true;" });
    const workerStartupAndFirstParseMs = performance.now() - startupStart;
    const roundTrips = [];
    for (let id = 2; id < 12; id += 1) {
      const start = performance.now();
      await workerRequest(worker, id, small);
      roundTrips.push(performance.now() - start);
    }
    roundTrips.sort((a, b) => a - b);
    const warmSmallWorkerRoundTripMedianMs = roundTrips[Math.floor(roundTrips.length / 2)];
    process.stdout.write(`${JSON.stringify({
      environment: { node: process.version, platform: process.platform, arch: process.arch, typescript: require("typescript/package.json").version },
      parserInitializationMs: Number(parserInitializationMs.toFixed(3)),
      workerStartupAndFirstParseMs: Number(workerStartupAndFirstParseMs.toFixed(3)),
      warmSmallDirectParseMedianMs: Number(warmSmallDirectParseMedianMs.toFixed(3)),
      warmSmallWorkerRoundTripMedianMs: Number(warmSmallWorkerRoundTripMedianMs.toFixed(3)),
      estimatedWorkerCommunicationOverheadMs: Number(Math.max(0, warmSmallWorkerRoundTripMedianMs - warmSmallDirectParseMedianMs).toFixed(3)),
      workerResourceLimits: worker.resourceLimits,
      direct,
      memory: "Per-worker heap is not directly observable from the parent; no attributable parser memory claim is made.",
    }, null, 2)}\n`);
  } finally {
    await worker.terminate();
  }
}

main().catch(() => {
  process.stderr.write("Parser benchmark failed with a sanitized error.\n");
  process.exitCode = 1;
});
