"use strict";

// The raw worker has no TypeScript loader. Tests assert these against LOGIC_LIMITS.
const JAVA_LIMITS = Object.freeze({ sourceBytes: 256 * 1024, astNodes: 200_000,
  functions: 25, records: 512, diagnostics: 50, resultBytes: 64 * 1024, timeoutMs: 2_500, depth: 128,
  nodes: 100, edges: 200, callSites: 25 });
const JAVA_ABI = 14;

module.exports = { JAVA_LIMITS, JAVA_ABI };
