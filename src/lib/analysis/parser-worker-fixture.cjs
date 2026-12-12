"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Test worker fixture exercises the CommonJS production entry. */

const { parentPort } = require("node:worker_threads");

parentPort.on("message", ({ id, fileName, sourceText }) => {
  if (sourceText === "__fixture_exit__") process.exit(1);
  const respond = () => {
    try {
      const { parseSource } = require("./typescript-parser-core.cjs");
      const fixtureSource = sourceText.startsWith("__fixture_") ? "const ready=1;" : sourceText;
      parentPort.postMessage({ id, ok: true, result: parseSource(fileName, fixtureSource) });
    } catch {
      parentPort.postMessage({ id, ok: false });
    }
  };
  if (sourceText === "__fixture_delay__") setTimeout(respond, 100);
  else if (sourceText === "__fixture_timeout__") { /* Intentionally never reply; the client timeout must terminate this worker. */ }
  else respond();
});
