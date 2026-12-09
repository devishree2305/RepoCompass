/** Deterministic synthetic sources; no customer or employer repository code. */
export const SYNTHETIC_REPOSITORY = {
  "src/index.ts": "\uFEFFimport Main, { type Model, create } from \"./lib/main.js\";\r\nimport * as indexed from \"./lib/indexed\";\r\nimport \"./side-effect.jsx\";\r\nimport fs from \"node:fs\";\r\nimport react from \"react\";\r\nimport Legacy = require(\"./lib/main\");\r\nexport { create as make } from \"./lib/main.js\";\r\nexport type { Model } from \"./lib/main.js\";\r\nexport * from \"./lib/util.js\";\r\nexport * as widgets from \"./lib/indexed\";\r\nexport { create as localMake };\r\nexport default create;\r\nconst lazy = import(\"./dynamic\");\r\nconst ambiguous = import(\"./ambiguous\");\r\nconst wrongCase = import(\"./casetarget\");\r\nconst missing = import(\"./missing\");\r\nconst computed = import(runtimeName);\r\nconst required = require(\"./lib/util.js\");\r\nconst nonliteral = require(runtimeName);\r\nexport function localCreate() { return create(); }",
  "src/lib/main.ts": "import { helper } from \"./util.js\";\nexport interface Model { value: string }\nexport type Shape = { x: number };\nexport enum Mode { Ready }\nexport class Main { constructor() {} run() { return helper(); } }\nexport function create(): Main { return new Main(); }\nexport const arrow = () => helper();\nexport const namedExpression = function innerName() { return helper(); };\nexport function overloaded(value: string): void;\nexport function overloaded(value: unknown) {}",
  "src/lib/util.js": "const main = require(\"./main.js\");\nexport function helper() { return main; }\nconst same = import(\"./util.js\");",
  "src/lib/indexed/index.tsx": "export const Widget = () => <main />; export default Widget;",
  "src/side-effect.jsx": "export default function SideEffect() { return null; }",
  "src/dynamic.ts": "export const loaded = true;",
  "src/ambiguous.js": "export const ambiguousJs = true;",
  "src/ambiguous.ts": "export const ambiguousTs = true;",
  "src/CaseTarget.ts": "export const exactCase = true;",
  "src/isolated.tsx": "export const isolated = () => <div />;",
  "src/self.ts": "import \"./self\"; export const self = true;",
  "src/escape.ts": "import \"../../../outside\"; export const escapeProbe = true;",
  "src/malformed.ts": "export function partial( {\nconst unfinished = ;",
} as const;

export type SyntheticRepositoryPath = keyof typeof SYNTHETIC_REPOSITORY;
