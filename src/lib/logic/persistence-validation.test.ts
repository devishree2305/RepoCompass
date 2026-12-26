import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LOGIC_LIMITS } from "./contracts";
import { extractJavaLogic } from "./java-extractor";
import { extractSpringEvidence } from "./java-spring";
import { copyJson, fileIdentity, logicVersions, validateFileInput, validateTotals, type FileSource, type LogicFileInput } from "./persistence-validation";
import { extractTypeScriptLogic } from "./typescript-extractor";

function fixture(source: string, java = false) {
  const run = { id: randomUUID(), repositoryId: randomUUID(), snapshotId: randomUUID(), ...logicVersions(java ? "spring" : "typescript") };
  const file: FileSource = { fileId: randomUUID(), ordinal: 0, relativePath: java ? "src/A.java" : "src/a.ts",
    language: java ? "java" : "typescript", contentSha256: createHash("sha256").update(source).digest("hex"), storedBytes: Buffer.byteLength(source), source };
  const base = { fileId: file.fileId, ordinal: file.ordinal, contentSha256: file.contentSha256 };
  return { run, file, base };
}

describe("logic persistence source and payload validation", () => {
  it("accepts exact JS/TS graph results and measures complete serialized functions", () => {
    const source = "\uFEFF// é😀\r\nfunction first(){return 1;} function second(){return 2;}";
    const { run, file, base } = fixture(source);
    const cfg = extractTypeScriptLogic(fileIdentity(run, file), source);
    const result = validateFileInput({ ...base, kind: "extracted", cfg, spring: null }, file, run);
    expect(result.coverage).toBe("complete");
    expect(result.functions.map(fn => fn.definition.name)).toEqual(["first", "second"]);
    expect(result.resultBytes).toBe(result.functions.reduce((bytes, fn) => bytes + Buffer.byteLength(JSON.stringify(fn)), 0));
    expect(result.usage.sourceBytes).toBe(Buffer.byteLength(source));
  });

  it("rejects forged source hash, snapshot, IDs, coordinates, duplicate and inconsistent outcomes", () => {
    const { run, file, base } = fixture("function f(){return 1;}");
    const cfg = extractTypeScriptLogic(fileIdentity(run, file), file.source!);
    const input: LogicFileInput = { ...base, kind: "extracted", cfg, spring: null };
    expect(() => validateFileInput(input, { ...file, source: "function f(){return 2;}" }, run)).toThrow();
    const mutate = (action: (copy: typeof cfg) => void) => {
      const altered = structuredClone(cfg); action(altered);
      expect(() => validateFileInput({ ...base, kind: "extracted", cfg: altered, spring: null }, file, run)).toThrow();
    };
    mutate(copy => { copy.functions[0].file.snapshotId = randomUUID(); });
    mutate(copy => { copy.functions[0].definition.id = "0".repeat(64); });
    mutate(copy => { copy.functions[0].definition.declaration.start.column++; });
    mutate(copy => { copy.functions[0].graph!.nodes.find(node => node.range)!.label = "fabricated"; });
    mutate(copy => { copy.functions.push(copy.functions[0]); copy.usage.functions++; });
    mutate(copy => { copy.usage.sourceBytes--; });
    mutate(copy => { copy.usage.elapsedMs = LOGIC_LIMITS.elapsedMsPerFile + 1; });
    mutate(copy => { copy.coverage = "unsupported"; copy.reasons = ["resource_limit"]; });
    expect(() => validateFileInput({ ...base, kind: "skipped", reason: "source_unavailable" }, file, run)).toThrow();
  });

  it("records missing or deliberately unadmitted source as explicit graphless outcomes", () => {
    const { run, file, base } = fixture("function f(){}");
    expect(validateFileInput({ ...base, contentSha256: null, kind: "skipped", reason: "source_unavailable" },
      { ...file, source: null, storedBytes: null, contentSha256: null }, run)).toMatchObject({ coverage: "unsupported", reasons: ["source_unavailable"], functions: [], resultBytes: 0 });
    expect(validateFileInput({ ...base, kind: "skipped", reason: "resource_limit" }, file, run)).toMatchObject({ coverage: "unsupported", usage: { sourceBytes: 0 } });
  });

  it("rederives Spring evidence identity and literal endpoints, rejects forged nested evidence and combined exhaustion", async () => {
    const source = `import org.springframework.web.bind.annotation.RestController; import org.springframework.web.bind.annotation.GetMapping;
      @RestController class A { @GetMapping("/x") void f(){service.find();} }`;
    const { run, file, base } = fixture(source, true);
    const cfg = await extractJavaLogic(fileIdentity(run, file), source);
    const spring = await extractSpringEvidence(fileIdentity(run, file, true), source);
    expect(spring.endpoints).toHaveLength(1);
    const accepted = validateFileInput({ ...base, kind: "extracted", cfg, spring }, file, run);
    expect(accepted.springEvidence?.endpoints[0].path).toBe("/x");
    expect(accepted.usage.astNodesVisited).toBe(cfg.usage.astNodesVisited + spring.usage.astNodesVisited);
    for (const modify of [
      (copy: typeof spring) => { copy.endpoints[0].path = "/forged"; },
      (copy: typeof spring) => { copy.evidence[0].id = "0".repeat(64); },
      (copy: typeof spring) => { copy.evidence[0].ownerId = "0".repeat(64); },
      (copy: typeof spring) => { copy.file!.snapshotId = randomUUID(); },
      (copy: typeof spring) => { copy.evidence[0].range.start.column++; },
      (copy: typeof spring) => { copy.usage.astNodesVisited = LOGIC_LIMITS.astNodesPerFile; },
    ]) {
      const copy = structuredClone(spring); modify(copy);
      expect(() => validateFileInput({ ...base, kind: "extracted", cfg, spring: copy }, file, run)).toThrow();
    }
    expect(() => validateFileInput({ ...base, kind: "extracted", cfg, spring: null }, file, run)).toThrow();
    expect(validateFileInput({ ...base, kind: "extracted", cfg, spring: { kind: "skipped", reason: "resource_limit" } }, file, run))
      .toMatchObject({ coverage: cfg.coverage, springCoverage: "unsupported", springReasons: ["resource_limit"], springEvidence: null,
        usage: { astNodesVisited: cfg.usage.astNodesVisited } });
  });

  it("detaches input without invoking getters and rejects unsupported JSONB representations", () => {
    const value = { item: { text: "é😀" } };
    const copied = copyJson(value);
    value.item.text = "changed";
    expect(copied).toEqual({ item: { text: "é😀" } });
    let invoked = false;
    const accessor = { get item() { invoked = true; return 1; } };
    expect(() => copyJson(accessor)).toThrow(); expect(invoked).toBe(false);
    const cycle: { self?: unknown } = {}; cycle.self = cycle;
    for (const invalid of [cycle, [1, , 3], { text: "\0" }, { text: "\ud800" }, new Date(), { toJSON: () => ({}) }]) {
      expect(() => copyJson(invalid)).toThrow();
    }
    expect(() => copyJson({ text: "😀".repeat(400) }, 100)).toThrow();
  });

  it("enforces aggregate limits separately from function-only byte accounting", () => {
    expect(() => validateTotals(1, 1, 2, 0, 1, 0, 1024)).not.toThrow();
    expect(() => validateTotals(1, 1, 2, 0, 1, 0, LOGIC_LIMITS.resultBytesPerRun + 1)).toThrow();
    expect(() => validateTotals(1, LOGIC_LIMITS.sourceBytesPerFile + 1, 2, 0, 1, 0, 0)).toThrow();
  });
});
