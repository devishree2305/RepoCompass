"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Production-layout Node smoke script. */

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const required = [
  "src/lib/logic/java-parser-core.cjs", "src/lib/logic/java-spring-core.cjs", "src/lib/logic/java-parser-limits.cjs", "src/lib/logic/java-parser-client.cjs", "src/lib/logic/java-parser-worker.cjs",
  "node_modules/web-tree-sitter/package.json", "node_modules/web-tree-sitter/LICENSE", "node_modules/web-tree-sitter/web-tree-sitter.cjs",
  "node_modules/web-tree-sitter/web-tree-sitter.wasm", "node_modules/tree-sitter-java/package.json",
  "node_modules/tree-sitter-java/LICENSE", "node_modules/tree-sitter-java/tree-sitter-java.wasm",
];
const traces = readdirSync(path.join(root, ".next", "server"), { recursive: true })
  .filter(name => name.endsWith(".nft.json"));
const matchedTrace = traces.find(name => {
  const trace = path.join(root, ".next", "server", name);
  const paths = new Set(JSON.parse(readFileSync(trace, "utf8")).files.map(file => path.resolve(path.dirname(trace), file)));
  return required.every(file => paths.has(path.resolve(root, file)));
});
assert(matchedTrace, "No built server trace contains every required Java parser artifact");

// The production worker route imports the shared queue and Java client. Its
// trace must include native assets. A bundled Java thread would instead use
// a relocated __dirname and a different WASM asset root.
const workerRouteTrace = path.join(root, ".next", "server", "app", "api", "health", "worker", "route.js.nft.json");
const workerPaths = new Set(JSON.parse(readFileSync(workerRouteTrace, "utf8")).files.map(file => path.resolve(path.dirname(workerRouteTrace), file)));
assert(required.every(file => workerPaths.has(path.resolve(root, file))), "The built worker route is missing Java parser assets");
const serverFiles = readdirSync(path.join(root, ".next", "server"), { recursive: true });
assert(!serverFiles.some(name => /\[worker thread\].*java-parser-worker/i.test(name)), "Java worker must launch its traced filesystem CJS entry");

// Mirror the trusted paths relative to the application root used by `next start`.
// The isolated copy contains only these traced Java files and the build marker;
// Node cannot fall back to the project's development node_modules.
const layout = mkdtempSync(path.join(tmpdir(), "repocompass-java-built-"));
const probe = String.raw`
const assert = require('node:assert/strict');
const path = require('node:path');
const {parseJavaRaw} = require('./src/lib/logic/java-parser-client.cjs');
assert(require.resolve('web-tree-sitter').startsWith(path.join(process.cwd(),'node_modules')+path.sep));
const source = '\uFEFF// é😀\r\npackage demo;\r\nclass A { int f(int n){return n;} }';
(async()=>{
  const mode = process.argv[1];
  if (mode === 'spring') {
    const fixture = '\uFEFF/* é😀 */\r\nimport org.springframework.web.bind.annotation.RestController;\r\nimport org.springframework.web.bind.annotation.GetMapping;\r\n@RestController class A { @GetMapping("/café") void f(){service.find("😀");} }';
    const result = await parseJavaRaw(fixture,{mode:'spring'});
    assert.equal(result.reason,null);
    const annotations = result.evidence.filter(item=>item.kind==='annotation');
    assert.deepEqual(annotations.map(item=>fixture.slice(...item.parts[0])),['RestController','GetMapping']);
    assert.equal(fixture.slice(...annotations[1].parts[1]),'("/café")');
    const call = result.evidence.find(item=>item.kind==='call');
    assert.equal(fixture.slice(...call.parts[0]),'find');
    assert.equal(fixture.slice(...call.parts[1]),'service');
    assert.equal(fixture.slice(...call.parts[2]),'("😀")');
    assert.equal(call.count,1);
    console.log(JSON.stringify({spring:'passed',node:process.version,platform:process.platform,call:call.span,visits:result.astNodesVisited}));
    return;
  }
  const result = await parseJavaRaw(source, mode === 'cfg' ? {mode:'cfg'} : {});
  if(mode !== 'ok' && mode !== 'cfg') {
    assert.equal(result.reason,'parser_unavailable');
    assert.deepEqual(result.declarations,[]);
    return;
  }
  assert.equal(result.reason,null);
  const method = result.declarations.find(item=>item.kind==='method');
  assert.equal(source.slice(...method.name),'f');
  assert.equal(source.slice(...method.body),'{return n;}');
  assert.equal(source.slice(...method.parameters),'(int n)');
  if (mode === 'cfg') {
    assert.deepEqual(method.graph.nodes.map(n=>n.kind), ['entry','normal_exit','exceptional_exit','return']);
    assert.deepEqual(method.graph.edges,[{kind:'next',from:0,to:3},{kind:'return',from:3,to:1}]);
    assert.equal(source.slice(...method.graph.nodes[3].span),'return n;');
    console.log('Java CFG worker topology passed from traced production layout.');
  }
  console.log(JSON.stringify({node:process.version,platform:process.platform,method:method.span,body:method.body,visits:result.astNodesVisited}));
})().catch(error=>{console.error(error); process.exitCode=1;});
`;
function run(mode) {
  const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } : {};
  const result = spawnSync(process.execPath, ["-e", probe, mode], { cwd: layout, env, encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  if (result.stdout) process.stdout.write(result.stdout);
}
try {
  for (const relative of [...required, ".next/BUILD_ID"]) {
    const target = path.join(layout, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(root, relative), target);
  }
  run("ok");
  run("cfg");
  run("spring");
  const grammar = path.join(layout, "node_modules/tree-sitter-java/tree-sitter-java.wasm");
  writeFileSync(grammar, Buffer.from("invalid WASM"));
  run("corrupt grammar");
  rmSync(grammar);
  run("missing grammar");
  copyFileSync(path.join(root, "node_modules/tree-sitter-java/tree-sitter-java.wasm"), grammar);
  const runtime = path.join(layout, "node_modules/web-tree-sitter/web-tree-sitter.wasm");
  writeFileSync(runtime, Buffer.from("invalid WASM"));
  run("corrupt runtime");
  rmSync(runtime);
  run("missing runtime");
  copyFileSync(path.join(root, "node_modules/web-tree-sitter/web-tree-sitter.wasm"),
    path.join(layout, "node_modules/web-tree-sitter/web-tree-sitter.wasm"));
  run("ok");
  run("cfg");
  run("spring");
  console.log(`Java worker production-layout smoke passed (${matchedTrace}; success, missing/corrupt grammar and runtime, recovery).`);
} finally {
  assert.equal(path.dirname(path.resolve(layout)), path.resolve(tmpdir()));
  assert(path.basename(layout).startsWith("repocompass-java-built-"));
  rmSync(layout, { recursive: true, force: true });
}
